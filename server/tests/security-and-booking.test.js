import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/test-placeholder';
process.env.ACCESS_TOKEN_SECRET = 'test-access-secret-that-is-long-enough-123456';
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-secret-that-is-long-enough-123456';
process.env.CLIENT_ORIGIN = 'http://localhost:5173';
process.env.SMTP_HOST = '';
process.env.SMTP_USER = '';
process.env.SMTP_PASSWORD = '';
process.env.SMTP_FROM = '';
process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS = 'false';

let mongo;
let app;
let User;
let Session;
let ClassSession;
let Product;
let ProductReview;
let Order;
let Coupon;
let ProductPaymentAttempt;
let RateLimitBucket;
let ClassPaymentHold;
let PasswordResetToken;
let SubAdminInvitation;
let SubAdminSubscriptionPayment;
let SubAdminSubscriptionPricing;

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  ({ default: app } = await import('../src/app.js'));
  ({ default: User } = await import('../src/models/User.js'));
  ({ default: Session } = await import('../src/models/Session.js'));
  ({ default: ClassSession } = await import('../src/models/ClassSession.js'));
  ({ default: Product } = await import('../src/models/Product.js'));
  ({ default: ProductReview } = await import('../src/models/ProductReview.js'));
  ({ default: Order } = await import('../src/models/Order.js'));
  ({ default: Coupon } = await import('../src/models/Coupon.js'));
  ({ default: ProductPaymentAttempt } = await import('../src/models/ProductPaymentAttempt.js'));
  ({ default: RateLimitBucket } = await import('../src/models/RateLimitBucket.js'));
  ({ default: ClassPaymentHold } = await import('../src/models/ClassPaymentHold.js'));
  ({ default: PasswordResetToken } = await import('../src/models/PasswordResetToken.js'));
  ({ default: SubAdminInvitation } = await import('../src/models/SubAdminInvitation.js'));
  ({ default: SubAdminSubscriptionPayment } = await import('../src/models/SubAdminSubscriptionPayment.js'));
  ({ default: SubAdminSubscriptionPricing } = await import('../src/models/SubAdminSubscriptionPricing.js'));
});

after(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Session.deleteMany({}),
    ClassSession.deleteMany({}),
    Product.deleteMany({}),
    ProductReview.deleteMany({}),
    Order.deleteMany({}),
    Coupon.deleteMany({}),
    ProductPaymentAttempt.deleteMany({}),
    RateLimitBucket.deleteMany({}),
    ClassPaymentHold.deleteMany({}),
    PasswordResetToken.deleteMany({}),
    SubAdminInvitation.deleteMany({}),
    SubAdminSubscriptionPayment.deleteMany({}),
    SubAdminSubscriptionPricing.deleteMany({}),
  ]);
});

async function getCsrf(agent) {
  const response = await agent.get('/api/auth/csrf').expect(200);
  return response.body.csrfToken;
}

async function registerUser(email) {
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);
  const response = await agent.post('/api/auth/register')
    .set('Origin', 'http://localhost:5173')
    .set('X-CSRF-Token', csrfToken)
    .send({ name: 'Test User', email, password: 'StrongPass123!' })
    .expect(201);
  return { agent, csrfToken, accessToken: response.body.accessToken, user: response.body.user, refreshCookie: response.headers['set-cookie'].find(value => value.startsWith('refreshToken=')) };
}

async function startSmtpCapture(messages) {
  const server = net.createServer(socket => {
    let buffer = '';
    let inMessage = false;
    let messageLines = [];
    socket.write('220 localhost ESMTP\r\n');
    socket.on('data', chunk => {
      buffer += chunk.toString();
      while (buffer.includes('\r\n')) {
        const boundary = buffer.indexOf('\r\n');
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (inMessage) {
          if (line === '.') {
            messages.push(messageLines.join('\r\n'));
            messageLines = [];
            inMessage = false;
            socket.write('250 Message accepted\r\n');
          } else {
            messageLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
        } else if (line.startsWith('EHLO') || line.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 SIZE 1000000\r\n');
        } else if (line === 'DATA') {
          inMessage = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

test('customers can save at most three delivery addresses', async () => {
  const customer = await registerUser('address-limit@example.com');
  const addAddress = index =>
    request(app)
      .post('/api/profile/addresses')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({
        label: `Home ${index}`,
        fullName: 'Test User',
        phone: '9876543210',
        line1: `${index} Main Street`,
        city: 'Pune',
        state: 'Maharashtra',
        postalCode: '411001',
      });

  for (let index = 1; index <= 3; index++)
    await addAddress(index).expect(201);
  const fourthAddress = await addAddress(4).expect(400);

  assert.equal(fourthAddress.body.code, 'ADDRESS_LIMIT');
  const user = await User.findById(customer.user.id);
  assert.equal(user.addresses.length, 3);
});

test('admins can create, edit, deactivate, and delete coupons', async () => {
  const administrator = await registerUser('coupon-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const couponInput = {
    code: 'WELCOME10',
    description: 'Welcome offer',
    discountType: 'percent',
    value: 10,
    maxDiscountAmount: 300,
    minimumOrderAmount: 500,
    usageLimit: 25,
    active: true,
  };
  const created = await request(app)
    .post('/api/admin/coupons')
    .set('Authorization', `Bearer ${administrator.accessToken}`)
    .send(couponInput)
    .expect(201);
  assert.equal(created.body.coupon.code, 'WELCOME10');
  assert.equal(created.body.coupon.maxDiscountAmount, 300);
  const updated = await request(app)
    .put(`/api/admin/coupons/${created.body.coupon._id}`)
    .set('Authorization', `Bearer ${administrator.accessToken}`)
    .send({ ...couponInput, active: false })
    .expect(200);
  assert.equal(updated.body.coupon.active, false);
  await request(app)
    .delete(`/api/admin/coupons/${created.body.coupon._id}`)
    .set('Authorization', `Bearer ${administrator.accessToken}`)
    .expect(200);
  const freeDelivery = await request(app)
    .post('/api/admin/coupons')
    .set('Authorization', `Bearer ${administrator.accessToken}`)
    .send({
      ...couponInput,
      code: 'SHIPFREE',
      discountType: 'shipping',
      value: 100,
      maxDiscountAmount: null,
    })
    .expect(201);
  assert.equal(freeDelivery.body.coupon.discountType, 'shipping');
});

test('offering game coupons apply to authenticated product checkout', async () => {
  const customer = await registerUser('offering-game-coupon@example.com');
  const product = await Product.create({
    name: 'Offering Game Checkout Product',
    price: 250,
    stock: 3,
    shippingWeightKg: 0.35,
  });
  const address = {
    fullName: 'Test User',
    phone: '9876543210',
    line1: 'Test Road',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411001',
  };
  const env = {
    CASHFREE_CLIENT_ID: process.env.CASHFREE_CLIENT_ID,
    CASHFREE_CLIENT_SECRET: process.env.CASHFREE_CLIENT_SECRET,
    SHIPROCKET_PICKUP_POSTCODE: process.env.SHIPROCKET_PICKUP_POSTCODE,
    SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
    SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
  };
  const originalFetch = globalThis.fetch;
  let cashfreeCreateAmount;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-cashfree-secret';
  process.env.SHIPROCKET_PICKUP_POSTCODE = '411001';
  process.env.SHIPROCKET_EMAIL = 'offering-game@example.test';
  process.env.SHIPROCKET_PASSWORD = 'test-shiprocket-password';
  globalThis.fetch = async (url, options) => {
    const requestUrl = String(url);
    if (requestUrl.endsWith('/auth/login'))
      return Response.json({ token: 'test-offering-game-shiprocket-token' });
    if (requestUrl.includes('/courier/serviceability/'))
      return Response.json({
        data: {
          available_courier_companies: [
            {
              courier_company_id: 8,
              courier_name: 'Test Courier',
              rate: 50,
              estimated_delivery_days: '2',
            },
          ],
        },
      });
    const body = JSON.parse(options.body);
    cashfreeCreateAmount = body.order_amount;
    return Response.json({
      order_id: body.order_id,
      payment_session_id: 'offering-game-payment-session',
    });
  };

  try {
    await request(app)
      .post('/api/orders/coupons/game-reward')
      .expect(401);
    await Coupon.create({
      code: 'PREVIOUSGAME',
      description: 'Previously redeemed game reward',
      discountType: 'percent',
      value: 5,
      usageLimit: 1,
      redeemedCount: 1,
      source: 'offering-game',
      issuedTo: customer.user.id,
    });
    const issued = await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({ claimId: '11111111-1111-4111-8111-111111111111' })
      .expect(201);
    const reward = issued.body.coupon;
    assert.equal(reward.discountType, 'percent');
    assert.equal(reward.value, 20);
    assert.match(reward.code, /^DV-20-/);
    assert.equal(
      (await Coupon.findOne({ code: 'PREVIOUSGAME' })).source,
      'offering-game-archived',
    );
    const coupon = await Coupon.findOne({ code: reward.code });
    assert.equal(coupon.source, 'offering-game');
    assert.equal(coupon.offeringGameRewardTier, 'large');
    assert.equal(String(coupon.issuedTo), customer.user.id);
    assert.equal(coupon.usageLimit, 1);

    const repeated = await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({ claimId: '11111111-1111-4111-8111-111111111111' })
      .expect(200);
    assert.equal(repeated.body.coupon.code, reward.code);
    const otherCustomer = await registerUser('another-offering-game-customer@example.com');
    await request(app)
      .post('/api/orders/coupons/validate')
      .set({ Authorization: `Bearer ${otherCustomer.accessToken}` })
      .send({
        code: reward.code,
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingCost: 50,
      })
      .expect(400);

    const gameDiscount = 250 * reward.value / 100;
    const validation = await request(app)
      .post('/api/orders/coupons/validate')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        code: reward.code,
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingCost: 50,
      })
      .expect(200);
    assert.equal(validation.body.coupon.discountAmount, gameDiscount);
    const checkout = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
        couponCode: reward.code,
      })
      .expect(201);
    assert.equal(cashfreeCreateAmount, 300 - gameDiscount);
    const attempt = await ProductPaymentAttempt.findById(checkout.body.attemptId);
    assert.equal(attempt.discountAmount, gameDiscount);
    assert.equal(attempt.coupon.code, reward.code);

    const repeatIssue = await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({ claimId: '22222222-2222-4222-8222-222222222222' })
      .expect(201);
    const repeatReward = repeatIssue.body.coupon;
    assert.equal(repeatReward.discountType, 'percent');
    assert.ok(repeatReward.value >= 5 && repeatReward.value <= 9);
    const repeatCoupon = await Coupon.findOne({ code: repeatReward.code });
    assert.equal(repeatCoupon.offeringGameRewardTier, 'repeat');
    assert.equal(repeatCoupon.source, 'offering-game');
    assert.equal(
      (await Coupon.findOne({ code: reward.code })).source,
      'offering-game-archived',
    );
    const repeatDiscount = 250 * repeatReward.value / 100;
    const repeatCheckout = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
        couponCode: repeatReward.code,
      })
      .expect(201);
    assert.equal(cashfreeCreateAmount, 300 - repeatDiscount);
    const repeatAttempt = await ProductPaymentAttempt.findById(
      repeatCheckout.body.attemptId,
    );
    assert.equal(repeatAttempt.discountAmount, repeatDiscount);
    const repeatedLowReward = await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({ claimId: '22222222-2222-4222-8222-222222222222' })
      .expect(200);
    assert.equal(repeatedLowReward.body.coupon.code, repeatReward.code);
    const thirdPlay = await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({ claimId: '33333333-3333-4333-8333-333333333333' })
      .expect(201);
    assert.ok(
      thirdPlay.body.coupon.value >= 5 && thirdPlay.body.coupon.value <= 9,
    );
    const rewardUser = await User.findById(customer.user.id).select(
      '+offeringGameHighRewardClaimed',
    );
    assert.equal(rewardUser.offeringGameHighRewardClaimed, true);

    await Coupon.create({
      code: 'FREESHIP',
      description: 'Free delivery test',
      discountType: 'shipping',
      value: 100,
      usageLimit: 1,
    });
    const freeDelivery = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
        couponCode: 'FREESHIP',
      })
      .expect(201);
    assert.equal(cashfreeCreateAmount, 250);
    const freeDeliveryAttempt = await ProductPaymentAttempt.findById(
      freeDelivery.body.attemptId,
    );
    assert.equal(freeDeliveryAttempt.discountAmount, 50);
    assert.equal(freeDeliveryAttempt.total, 250);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('offering game rewards are restricted to customers', async () => {
  for (const role of ['admin', 'sub_admin']) {
    const account = await registerUser(`offering-game-${role}@example.com`);
    await User.updateOne(
      { _id: account.user.id },
      { $set: { role } },
    );
    await request(app)
      .post('/api/orders/coupons/game-reward')
      .set({ Authorization: `Bearer ${account.accessToken}` })
      .send({ claimId: role === 'admin'
        ? '44444444-4444-4444-8444-444444444444'
        : '55555555-5555-4555-8555-555555555555' })
      .expect(403);
  }
});

test('cookie-backed authentication rejects unsafe requests without a valid CSRF token', async () => {
  const agent = request.agent(app);
  await getCsrf(agent);
  await agent.post('/api/auth/login')
    .set('Origin', 'http://localhost:5173')
    .send({ email: 'nobody@example.com', password: 'incorrect' })
    .expect(403);
});

test('refresh token rotation revokes the old token and creates a different active token', async () => {
  const user = await registerUser('rotation@example.com');
  assert.ok(user.refreshCookie, 'registration should set HttpOnly refresh cookie');
  const originalToken = decodeURIComponent(user.refreshCookie.split(';')[0].slice('refreshToken='.length));
  const originalHash = (await import('../src/utils/tokens.js')).hashToken(originalToken);

  const response = await user.agent.post('/api/auth/refresh')
    .set('Origin', 'http://localhost:5173')
    .set('X-CSRF-Token', user.csrfToken)
    .expect(200);
  assert.ok(response.body.accessToken);

  const oldSession = await Session.findOne({ refreshHash: originalHash });
  assert.ok(oldSession?.revokedAt, 'old refresh token must be revoked');
  assert.ok(oldSession?.replacedByHash, 'old token must point to replacement hash');
  const replacementCookie = response.headers['set-cookie'].find(value => value.startsWith('refreshToken='));
  assert.ok(replacementCookie);
  const replacementToken = decodeURIComponent(replacementCookie.split(';')[0].slice('refreshToken='.length));
  assert.notEqual(replacementToken, originalToken);
  const replacementHash = (await import('../src/utils/tokens.js')).hashToken(replacementToken);
  assert.ok(await Session.findOne({ refreshHash: replacementHash, revokedAt: null }));
});

test('login does not revalidate unrelated legacy profile data', async () => {
  const account = await registerUser('legacy-profile-login@example.com');
  await User.collection.updateOne(
    { _id: new mongoose.Types.ObjectId(account.user.id) },
    {
      $set: {
        addresses: [{ fullName: '', phone: '' }],
      },
    },
  );

  await account.agent
    .post('/api/auth/login')
    .set('Origin', 'http://localhost:5173')
    .set('X-CSRF-Token', account.csrfToken)
    .send({
      email: 'legacy-profile-login@example.com',
      password: 'StrongPass123!',
    })
    .expect(200);
});

test('guest refresh attempts do not exhaust the login authentication limit', async () => {
  const customer = await registerUser('refresh-limit@example.com');
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);

  for (let attempt = 0; attempt < 12; attempt++) {
    await agent.post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .expect(401);
  }

  const response = await agent.post('/api/auth/login')
    .set('Origin', 'http://localhost:5173')
    .set('X-CSRF-Token', csrfToken)
    .send({ email: 'refresh-limit@example.com', password: 'StrongPass123!' })
    .expect(200);
  assert.equal(response.body.user.id, customer.user.id);
});

test('password reset verifies a delivered OTP and revokes existing sessions', async () => {
  const customer = await registerUser('reset-password@example.com');
  const messages = [];
  const smtp = await startSmtpCapture(messages);
  const envKeys = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'SMTP_FROM',
  ];
  const originalEnv = Object.fromEntries(
    envKeys.map(key => [key, process.env[key]]),
  );
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_USER = '';
  process.env.SMTP_PASSWORD = '';
  process.env.SMTP_FROM = 'Divine Vikas <support@divinevikas.test>';

  try {
    const response = await customer.agent
      .post('/api/auth/password-reset/request')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', customer.csrfToken)
      .send({ email: 'reset-password@example.com' })
      .expect(202);
    assert.match(response.body.message, /sent to its email/);
    assert.equal(messages.length, 1);
    const otp = messages[0].match(/password reset code is (\d{6})/i)?.[1];
    assert.ok(otp, 'email should include the six-digit reset code');

    const resetRecord = await PasswordResetToken.findOne({
      user: customer.user.id,
    });
    assert.ok(resetRecord);
    assert.notEqual(resetRecord.otpHash, otp);
    assert.equal(
      resetRecord.expiresAt.getTime() - resetRecord.lastSentAt.getTime(),
      10 * 60 * 1000,
      'reset code should remain valid for ten minutes',
    );
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(customer.user.id) },
      { $set: { addresses: [{ fullName: '', phone: '' }] } },
    );

    const agent = request.agent(app);
    const csrfToken = await getCsrf(agent);
    await agent
      .post('/api/auth/password-reset/confirm')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'reset-password@example.com',
        otp: otp === '000000' ? '000001' : '000000',
        password: 'NewStrongPass123!',
      })
      .expect(400);

    const resetResponse = await agent
      .post('/api/auth/password-reset/confirm')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'reset-password@example.com',
        otp,
        password: 'NewStrongPass123!',
      })
      .expect(200);
    assert.match(resetResponse.body.message, /Password updated/);
    assert.ok(
      (await PasswordResetToken.findById(resetRecord._id)).consumedAt,
      'reset code should be single use',
    );
    assert.equal(
      await Session.countDocuments({
        user: customer.user.id,
        revokedAt: null,
      }),
      0,
      'all existing refresh sessions should be revoked',
    );

    await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        email: 'reset-password@example.com',
        password: 'NewStrongPass123!',
      })
      .expect(200);
  } finally {
    await new Promise(resolve => smtp.server.close(resolve));
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('confirmed orders and class bookings send one confirmation email each', async () => {
  const customer = await registerUser('confirmation-email@example.com');
  const messages = [];
  const smtp = await startSmtpCapture(messages);
  const envKeys = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'SMTP_FROM',
  ];
  const originalEnv = Object.fromEntries(
    envKeys.map(key => [key, process.env[key]]),
  );
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_USER = '';
  process.env.SMTP_PASSWORD = '';
  process.env.SMTP_FROM = 'Divine Vikas <support@divinevikas.test>';

  try {
    const product = await Product.create({ name: 'Temple Rose', price: 250 });
    const order = await Order.create({
      user: customer.user.id,
      items: [{ product: product._id, name: product.name, price: 250, quantity: 2 }],
      total: 500,
      shippingAddress: {
        fullName: 'Test User',
        phone: '9876543210',
        line1: '1 Main Street',
        city: 'Pune',
        state: 'Maharashtra',
        postalCode: '411001',
      },
      paymentMethod: 'cashfree',
      paymentStatus: 'paid',
      status: 'paid',
    });
    const paymentOrderId = 'class-confirmation-payment';
    const session = await ClassSession.create({
      title: 'Fragrance Workshop',
      instructorName: 'Instructor',
      startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      price: 300,
      durationMinutes: 60,
      seats: ['S01', 'S02'].map(seatNumber => ({
        seatNumber,
        status: 'booked',
        bookedBy: customer.user.id,
        paymentOrderId,
      })),
    });
    const {
      notifyClassBookingConfirmation,
      notifyOrderConfirmation,
    } = await import('../src/services/emailNotificationService.js');

    await notifyOrderConfirmation(order._id);
    await notifyClassBookingConfirmation(session._id, paymentOrderId);
    await notifyOrderConfirmation(order._id);
    await notifyClassBookingConfirmation(session._id, paymentOrderId);

    assert.equal(messages.length, 2);
    assert.match(messages[0], /Order #/);
    assert.match(messages[0], /Temple Rose/);
    assert.match(messages[1], /Your class booking is confirmed/);
    assert.match(messages[1], /S01, S02/);
    assert.equal(
      (await Order.findById(order._id)).emailNotification.status,
      'sent',
    );
    const confirmedSession = await ClassSession.findById(session._id);
    assert.ok(
      confirmedSession.seats.every(
        seat => seat.emailNotification.status === 'sent',
      ),
    );
  } finally {
    await new Promise(resolve => smtp.server.close(resolve));
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('five failed logins lock the account and correct password is rejected during lockout', async () => {
  const user = await registerUser('lockout@example.com');
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);
  const priorTrustProxy = app.get('trust proxy');
  app.set('trust proxy', true);
  const login = password =>
    agent.post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .set('X-Forwarded-For', '198.51.100.42')
      .send({ email: 'lockout@example.com', password });
  try {
    for (let i = 0; i < 4; i++) {
      await login('wrong-password').expect(401);
      assert.equal(
        (await User.findById(user.user.id).select('+failedLoginAttempts'))
          .failedLoginAttempts,
        i + 1,
      );
    }
    await login('wrong-password').expect(423);
    const lockedUser = await User.findById(user.user.id).select(
      '+failedLoginAttempts +lockUntil',
    );
    assert.equal(lockedUser.failedLoginAttempts, 5);
    assert.ok(lockedUser.lockUntil > new Date());
    await login('StrongPass123!').expect(423);
  } finally {
    app.set('trust proxy', priorTrustProxy);
  }
});

test('two concurrent users cannot book the same class seat', async () => {
  const first = await registerUser('first@example.com');
  const second = await registerUser('second@example.com');
  await User.updateMany(
    { _id: { $in: [first.user.id, second.user.id] } },
    { $set: { phone: '9876543210' } },
  );
  const session = await ClassSession.create({
    title: 'Concurrency Test Class', instructorName: 'Instructor', startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 500, durationMinutes: 60, seats: [{ seatNumber: 'S01', status: 'available' }]
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  let cashfreeOrderExpiry;
  let cashfreeCustomerPhone;
  let cashfreeReturnUrl;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    cashfreeOrderExpiry = body.order_expiry_time;
    cashfreeCustomerPhone = body.customer_details.customer_phone;
    cashfreeReturnUrl = body.order_meta.return_url;
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'test-payment-session',
    }), { status: 200 });
  };
  try {
    const users = [first, second];
    const book = user => request(app).post(`/api/classes/${session._id}/seats/S01/payment`)
      .set('Authorization', `Bearer ${user.accessToken}`).set('Origin', 'http://localhost:5173')
      .send({});
    const results = await Promise.all(users.map(book));
    assert.equal(results.filter(result => result.status === 201).length, 1, 'exactly one payment session may reserve the seat');
    assert.equal(results.filter(result => result.status === 409 && result.body.code === 'SEAT_UNAVAILABLE').length, 1, 'other request must conflict');
    const winnerIndex = results.findIndex(result => result.status === 201);
    const stored = await ClassSession.findById(session._id).lean();
    assert.equal(stored.seats[0].status, 'pending_payment');
    assert.equal(stored.seats[0].bookedBy.toString(), users[winnerIndex].user.id);
    assert.ok(stored.seats[0].paymentSessionId);
    assert.equal(cashfreeCustomerPhone, '9876543210');
    assert.equal(results[winnerIndex].body.payment.returnUrl, cashfreeReturnUrl);
    assert.match(cashfreeReturnUrl, /payment=return&class_id=.*&seat=S01$/);
    const expiryMs = Date.parse(cashfreeOrderExpiry);
    assert.ok(expiryMs - Date.now() > 15 * 60 * 1000, 'Cashfree expiry must be more than 15 minutes away');
    assert.ok(expiryMs - Date.now() < 30 * 24 * 60 * 60 * 1000, 'Cashfree expiry must be less than 30 days away');
    assert.equal(expiryMs, new Date(stored.seats[0].holdExpiresAt).getTime());
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('verified class payment confirms the seat', async () => {
  const customer = await registerUser('class-payment@example.com');
  await User.findByIdAndUpdate(customer.user.id, { phone: '9876543210' });
  const session = await ClassSession.create({
    title: 'Paid Class', instructorName: 'Instructor', startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 500, durationMinutes: 60, seats: [{ seatNumber: 'S01', status: 'available' }]
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: 'SUCCESS', payment_amount: 500, cf_payment_id: 'test-payment-id' },
      ]), { status: 200 });
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'test-payment-session',
    }), { status: 200 });
  };
  try {
    await request(app).post(`/api/classes/${session._id}/seats/S01/payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`).set('Origin', 'http://localhost:5173')
      .send({}).expect(201);
    const response = await request(app)
      .post(`/api/classes/${session._id}/seats/S01/verify-payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`).set('Origin', 'http://localhost:5173')
      .expect(200);
    assert.equal(response.body.paymentStatus, 'paid');
    assert.equal((await ClassSession.findById(session._id)).seats[0].status, 'booked');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('customer can hold and pay for up to two class seats in one order', async () => {
  const customer = await registerUser('class-group-payment@example.com');
  await User.findByIdAndUpdate(customer.user.id, { phone: '9876543210' });
  const session = await ClassSession.create({
    title: 'Group Booking Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: ['S01', 'S02', 'S03', 'S04'].map((seatNumber) => ({
      seatNumber,
      status: 'available',
    })),
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  let orderAmount;
  let cashfreeCustomerEmail;
  let cashfreeCustomerPhone;
  let paymentStatus = 'SUCCESS';
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: paymentStatus, payment_amount: orderAmount, cf_payment_id: 'group-payment-id' },
      ]), { status: 200 });
    const body = JSON.parse(options.body);
    orderAmount = body.order_amount;
    cashfreeCustomerEmail = body.customer_details.customer_email;
    cashfreeCustomerPhone = body.customer_details.customer_phone;
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'group-payment-session',
    }), { status: 200 });
  };
  try {
    const headers = {
      Authorization: `Bearer ${customer.accessToken}`,
      Origin: 'http://localhost:5173',
    };
    const payment = await request(app)
      .post(`/api/classes/${session._id}/seats/payment`)
      .set(headers)
      .send({
        seatNumbers: ['S01', 'S02'],
        email: 'Booking.Contact@example.com',
        phone: '+91 9876543210',
      })
      .expect(201);
    assert.equal(orderAmount, 500);
    assert.equal(cashfreeCustomerEmail, 'booking.contact@example.com');
    assert.equal(cashfreeCustomerPhone, '9876543210');
    assert.deepEqual(payment.body.payment.seatNumbers, ['S01', 'S02']);
    const heldSession = await ClassSession.findById(session._id).lean();
    const heldSeats = heldSession.seats.filter(
      (seat) => seat.paymentOrderId === payment.body.payment.paymentOrderId,
    );
    assert.equal(heldSeats.length, 2);
    assert.ok(heldSeats.every((seat) => seat.status === 'pending_payment'));
    assert.ok(heldSeats.every((seat) => seat.holdExpiresAt.getTime() === heldSeats[0].holdExpiresAt.getTime()));
    const otherSession = await ClassSession.create({
      title: 'Second Group Session',
      instructorName: 'Instructor',
      startsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      price: 250,
      durationMinutes: 45,
      seats: [{ seatNumber: 'S01', status: 'available' }],
    });
    const activeHold = await request(app)
      .post(`/api/classes/${otherSession._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01'] })
      .expect(409);
    assert.equal(activeHold.body.code, 'CLASS_PAYMENT_IN_PROGRESS');
    assert.equal(
      (await ClassSession.findById(otherSession._id)).seats[0].status,
      'available',
    );
    const { processClassPaymentWebhook } = await import('../src/controllers/classSessionController.js');
    assert.equal(await processClassPaymentWebhook({
      paymentOrderId: payment.body.payment.paymentOrderId,
      paymentStatus: 'SUCCESS',
      paymentId: 'group-payment-id',
      paymentAmount: 500,
    }), true);
    assert.equal(await ClassPaymentHold.countDocuments({ accountId: customer.user.id }), 0);

    await request(app)
      .post(`/api/classes/${session._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01', 'S04'] })
      .expect(409);
    assert.equal(
      (await ClassSession.findById(session._id)).seats.find(
        (seat) => seat.seatNumber === 'S04',
      ).status,
      'available',
      'a group reservation must not partially hold seats',
    );

    await request(app)
      .post(`/api/classes/${session._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01', 'S02', 'S03'] })
      .expect(400);

    const verification = await request(app)
      .post(`/api/classes/${session._id}/payments/${payment.body.payment.paymentOrderId}/verify`)
      .set(headers)
      .expect(200);
    assert.equal(verification.body.paymentStatus, 'paid');
    assert.deepEqual(verification.body.booking.seatNumbers, ['S01', 'S02']);
    const bookedSession = await ClassSession.findById(session._id).lean();
    assert.ok(
      bookedSession.seats
        .filter((seat) => ['S01', 'S02'].includes(seat.seatNumber))
        .every((seat) => seat.status === 'booked'),
    );
    assert.equal(bookedSession.seats.find((seat) => seat.seatNumber === 'S04').status, 'available');

    paymentStatus = 'FAILED';
    const failedSession = await ClassSession.create({
      title: 'Failed Group Booking',
      instructorName: 'Instructor',
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
      price: 250,
      durationMinutes: 45,
      seats: ['S01', 'S02'].map((seatNumber) => ({
        seatNumber,
        status: 'available',
      })),
    });
    const failedPayment = await request(app)
      .post(`/api/classes/${failedSession._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01', 'S02'] })
      .expect(201);
    const failedVerification = await request(app)
      .post(`/api/classes/${failedSession._id}/payments/${failedPayment.body.payment.paymentOrderId}/verify`)
      .set(headers)
      .expect(200);
    assert.equal(failedVerification.body.paymentStatus, 'failed');
    assert.ok(
      (await ClassSession.findById(failedSession._id))
        .seats.every((seat) => seat.status === 'available'),
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('class booking rejects invalid contact details before holding seats', async () => {
  const customer = await registerUser('class-contact-validation@example.com');
  const session = await ClassSession.create({
    title: 'Contact Validation Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });
  const headers = {
    Authorization: `Bearer ${customer.accessToken}`,
    Origin: 'http://localhost:5173',
  };
  const invalidEmail = await request(app)
    .post(`/api/classes/${session._id}/seats/payment`)
    .set(headers)
    .send({ seatNumbers: ['S01'], email: 'not-an-email', phone: '9876543210' })
    .expect(400);
  assert.equal(invalidEmail.body.code, 'INVALID_BOOKING_EMAIL');
  const invalidPhone = await request(app)
    .post(`/api/classes/${session._id}/seats/payment`)
    .set(headers)
    .send({ seatNumbers: ['S01'], email: 'valid@example.com', phone: '12345' })
    .expect(400);
  assert.equal(invalidPhone.body.code, 'INVALID_BOOKING_PHONE');
  assert.equal(await ClassPaymentHold.countDocuments({ accountId: customer.user.id }), 0);
  assert.equal((await ClassSession.findById(session._id)).seats[0].status, 'available');
});

test('class payment creation is rate-limited per account', async () => {
  const customer = await registerUser('class-rate-limit@example.com');
  const headers = {
    Authorization: `Bearer ${customer.accessToken}`,
    Origin: 'http://localhost:5173',
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    await request(app)
      .post('/api/classes/not-a-class-id/seats/payment')
      .set(headers)
      .send({ seatNumbers: ['S01'] })
      .expect(400);
  }
  const limited = await request(app)
    .post('/api/classes/not-a-class-id/seats/payment')
    .set(headers)
    .send({ seatNumbers: ['S01'] })
    .expect(429);
  assert.equal(limited.body.code, 'CLASS_BOOKING_RATE_LIMITED');
  assert.ok(Number(limited.headers['retry-after']) > 0);
});

test('admin class list includes past and upcoming sessions', async () => {
  const administrator = await registerUser('class-list-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const pastSession = await ClassSession.create({
    title: 'Past Class Session',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() - 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'booked' }],
  });
  const upcomingSession = await ClassSession.create({
    title: 'Upcoming Class Session',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });

  const defaultView = await request(app)
    .get('/api/admin/classes')
    .set('Authorization', 'Bearer ' + administrator.accessToken)
    .expect(200);
  assert.deepEqual(
    defaultView.body.sessions.map((session) => session._id),
    [upcomingSession._id.toString()],
  );
  const response = await request(app)
    .get('/api/admin/classes?view=all')
    .set('Authorization', 'Bearer ' + administrator.accessToken)
    .expect(200);
  assert.deepEqual(
    response.body.sessions.map((session) => session._id),
    [upcomingSession._id.toString(), pastSession._id.toString()],
  );
  assert.equal(response.body.sessions[1].seats[0].status, 'booked');
  const pastOnly = await request(app)
    .get('/api/admin/classes?view=past&search=Past%20Class')
    .set('Authorization', 'Bearer ' + administrator.accessToken)
    .expect(200);
  assert.deepEqual(
    pastOnly.body.sessions.map((session) => session._id),
    [pastSession._id.toString()],
  );
});

test('terminal failed class payment webhook immediately releases every held seat', async () => {
  const customer = await registerUser('class-webhook-failed@example.com');
  const paymentOrderId = `CLS${crypto.randomUUID().replace(/-/g, '')}`;
  const session = await ClassSession.create({
    title: 'Failed Webhook Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: ['S01', 'S02'].map((seatNumber) => ({
      seatNumber,
      status: 'pending_payment',
      bookedBy: customer.user.id,
      holdExpiresAt: new Date(Date.now() + 20 * 60 * 1000),
      paymentOrderId,
      paymentSessionId: 'failed-webhook-session',
    })),
  });
  await ClassPaymentHold.create({
    accountId: customer.user.id,
    classId: session._id,
    paymentOrderId,
    seatNumbers: ['S01', 'S02'],
    expiresAt: new Date(Date.now() + 20 * 60 * 1000),
  });

  const { processClassPaymentWebhook } = await import('../src/controllers/classSessionController.js');
  assert.equal(
    await processClassPaymentWebhook({
      paymentOrderId,
      paymentStatus: 'FAILED',
      paymentId: 'failed-payment-id',
      paymentAmount: 500,
    }),
    true,
  );
  const released = await ClassSession.findById(session._id).lean();
  assert.ok(released.seats.every((seat) => seat.status === 'available'));
  assert.ok(released.seats.every((seat) => seat.bookedBy === null));
  assert.equal(await ClassPaymentHold.countDocuments({ accountId: customer.user.id }), 0);
});

test('failed class payment releases the held seat without booking it', async () => {
  const customer = await registerUser('class-payment-failed@example.com');
  await User.findByIdAndUpdate(customer.user.id, { phone: '9876543210' });
  const session = await ClassSession.create({
    title: 'Unpaid Class', instructorName: 'Instructor', startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250, durationMinutes: 45, seats: [{ seatNumber: 'S01', status: 'available' }]
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: 'FAILED', payment_amount: 250 },
      ]), { status: 200 });
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'test-payment-session',
    }), { status: 200 });
  };
  try {
    await request(app).post(`/api/classes/${session._id}/seats/S01/payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`).set('Origin', 'http://localhost:5173')
      .send({}).expect(201);
    const response = await request(app)
      .post(`/api/classes/${session._id}/seats/S01/verify-payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`).set('Origin', 'http://localhost:5173')
      .expect(200);
    assert.equal(response.body.paymentStatus, 'failed');
    const stored = await ClassSession.findById(session._id).lean();
    assert.equal(stored.seats[0].status, 'available');
    assert.equal(stored.seats[0].bookedBy, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('pending class payment keeps the seat held and does not book it', async () => {
  const customer = await registerUser('class-payment-pending@example.com');
  await User.findByIdAndUpdate(customer.user.id, { phone: '9876543210' });
  const session = await ClassSession.create({
    title: 'Pending Class', instructorName: 'Instructor', startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250, durationMinutes: 45, seats: [{ seatNumber: 'S01', status: 'available' }]
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: 'PENDING', payment_amount: 250 },
      ]), { status: 200 });
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'test-payment-session',
    }), { status: 200 });
  };
  try {
    await request(app).post(`/api/classes/${session._id}/seats/S01/payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .set('Origin', 'http://localhost:5173')
      .send({}).expect(201);
    const response = await request(app)
      .post(`/api/classes/${session._id}/seats/S01/verify-payment`)
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .set('Origin', 'http://localhost:5173')
      .expect(200);
    assert.equal(response.body.paymentStatus, 'pending');
    const stored = await ClassSession.findById(session._id).lean();
    assert.equal(stored.seats[0].status, 'pending_payment');
    assert.notEqual(stored.seats[0].status, 'booked');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('customers can safely resume their own active class payment hold', async () => {
  const customer = await registerUser('resume-class-payment@example.com');
  const otherCustomer = await registerUser('other-resume-class-payment@example.com');
  const paymentOrderId = `CLS${crypto.randomUUID().replace(/-/g, '')}`;
  const paymentSessionId = 'resumable-cashfree-session';
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const session = await ClassSession.create({
    title: 'Resume Payment Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [
      {
        seatNumber: 'S01',
        status: 'pending_payment',
        bookedBy: customer.user.id,
        holdExpiresAt: expiresAt,
        paymentOrderId,
        paymentSessionId,
      },
    ],
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async () =>
    new Response(JSON.stringify([]), { status: 200 });
  try {
    const holds = await request(app)
      .get('/api/classes/my-payment-holds')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    assert.equal(holds.body.holds.length, 1);
    assert.equal(holds.body.holds[0].classId, session._id.toString());
    assert.deepEqual(holds.body.holds[0].seatNumbers, ['S01']);
    assert.equal(holds.body.holds[0].paymentSessionId, undefined);
    const publicSessions = await request(app).get('/api/classes').expect(200);
    const publicSeat = publicSessions.body.sessions
      .find((item) => item._id === session._id.toString())
      .seats[0];
    assert.deepEqual(publicSeat, { seatNumber: 'S01', status: 'pending_payment' });

    const hiddenFromOtherUser = await request(app)
      .get('/api/classes/my-payment-holds')
      .set({ Authorization: `Bearer ${otherCustomer.accessToken}` })
      .expect(200);
    assert.deepEqual(hiddenFromOtherUser.body.holds, []);
    await request(app)
      .post(`/api/classes/${session._id}/payments/${paymentOrderId}/resume`)
      .set({ Authorization: `Bearer ${otherCustomer.accessToken}` })
      .expect(404);

    const resumed = await request(app)
      .post(`/api/classes/${session._id}/payments/${paymentOrderId}/resume`)
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    assert.equal(resumed.body.paymentStatus, 'pending');
    assert.equal(resumed.body.payment.paymentSessionId, paymentSessionId);
    assert.equal(resumed.body.payment.environment, 'sandbox');
    assert.deepEqual(resumed.body.booking.seatNumbers, ['S01']);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('customer can release class seats when Cashfree confirms no payment was attempted', async () => {
  const customer = await registerUser('cancel-class-payment@example.com');
  const session = await ClassSession.create({
    title: 'Cancel Payment Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  let cancelRequested = false;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: 'NOT_ATTEMPTED', payment_amount: 250 },
      ]), { status: 200 });
    if (String(url).endsWith('/cancel')) cancelRequested = true;
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'cancel-test-payment-session',
    }), { status: 200 });
  };
  try {
    const headers = { Authorization: `Bearer ${customer.accessToken}` };
    const payment = await request(app)
      .post(`/api/classes/${session._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01'], email: customer.user.email, phone: '9876543210' })
      .expect(201);
    const paymentOrderId = payment.body.payment.paymentOrderId;
    assert.equal((await ClassSession.findById(session._id)).seats[0].status, 'pending_payment');

    const cancelled = await request(app)
      .post(`/api/classes/${session._id}/payments/${paymentOrderId}/cancel`)
      .set(headers)
      .expect(200);
    assert.equal(cancelRequested, false);
    assert.equal(cancelled.body.paymentStatus, 'cancelled');
    assert.equal((await ClassSession.findById(session._id)).seats[0].status, 'available');
    assert.equal(await ClassPaymentHold.countDocuments({ accountId: customer.user.id }), 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('customer cannot release class seats while Cashfree is processing payment', async () => {
  const customer = await registerUser('pending-class-payment@example.com');
  const session = await ClassSession.create({
    title: 'Pending Payment Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  let cancelRequested = false;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/payments'))
      return new Response(JSON.stringify([
        { payment_status: 'PENDING', payment_amount: 250 },
      ]), { status: 200 });
    if (String(url).endsWith('/cancel')) cancelRequested = true;
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      order_id: body.order_id,
      payment_session_id: 'pending-test-payment-session',
    }), { status: 200 });
  };
  try {
    const headers = { Authorization: `Bearer ${customer.accessToken}` };
    const payment = await request(app)
      .post(`/api/classes/${session._id}/seats/payment`)
      .set(headers)
      .send({ seatNumbers: ['S01'], email: customer.user.email, phone: '9876543210' })
      .expect(201);
    const paymentOrderId = payment.body.payment.paymentOrderId;

    const response = await request(app)
      .post(`/api/classes/${session._id}/payments/${paymentOrderId}/cancel`)
      .set(headers)
      .expect(409);
    assert.equal(response.body.code, 'PAYMENT_CANCELLATION_PENDING');
    assert.equal(cancelRequested, false);
    assert.equal((await ClassSession.findById(session._id)).seats[0].status, 'pending_payment');
    assert.equal(await ClassPaymentHold.countDocuments({ accountId: customer.user.id }), 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined) delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('admin can price an existing upcoming class before any seat is reserved', async () => {
  const administrator = await registerUser('class-price-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const session = await ClassSession.create({
    title: 'Legacy Class', instructorName: 'Instructor', startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 0, durationMinutes: 45, seats: [{ seatNumber: 'S01', status: 'available' }]
  });
  const response = await request(app)
    .patch(`/api/admin/classes/${session._id}/price`)
    .set('Authorization', `Bearer ${administrator.accessToken}`)
    .set('Origin', 'http://localhost:5173')
    .send({ price: 350 })
    .expect(200);
  assert.equal(response.body.session.price, 350);
  assert.equal((await ClassSession.findById(session._id)).price, 350);
});

test('admin can edit an upcoming class while preserving held and booked seats', async () => {
  const administrator = await registerUser('class-edit-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const session = await ClassSession.create({
    title: 'Editable Class',
    instructorName: 'Old Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });
  const headers = {
    Authorization: `Bearer ${administrator.accessToken}`,
    Origin: 'http://localhost:5173',
  };
  const updated = await request(app)
    .put(`/api/admin/classes/${session._id}`)
    .set(headers)
    .send({
      title: 'Updated Class',
      description: 'Updated details',
      instructorName: 'New Instructor',
      startsAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      price: 375,
      durationMinutes: 90,
      seatCount: 2,
    })
    .expect(200);
  assert.equal(updated.body.session.title, 'Updated Class');
  assert.equal(updated.body.session.instructorName, 'New Instructor');
  assert.equal(updated.body.session.seats.length, 2);

  await ClassSession.updateOne(
    { _id: session._id },
    {
      $set: {
        'seats.0.status': 'booked',
        'seats.0.bookedBy': administrator.user.id,
        'seats.0.paymentOrderId': 'booked-order',
        'seats.1.status': 'pending_payment',
        'seats.1.bookedBy': administrator.user.id,
        'seats.1.paymentOrderId': 'pending-order',
        'seats.1.holdExpiresAt': new Date(Date.now() + 10 * 60 * 1000),
      },
    },
  );
  await request(app)
    .put(`/api/admin/classes/${session._id}`)
    .set(headers)
    .send({
      title: 'Blocked Edit',
      instructorName: 'New Instructor',
      startsAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      price: 400,
      durationMinutes: 60,
      seatCount: 1,
    })
    .expect(409);

  const updatedWithBookings = await request(app)
    .put(`/api/admin/classes/${session._id}`)
    .set(headers)
    .send({
      title: 'Updated While Booked',
      description: 'Existing seats remain intact',
      instructorName: 'New Instructor',
      startsAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
      price: 425,
      durationMinutes: 75,
      seatCount: 3,
    })
    .expect(200);
  assert.equal(updatedWithBookings.body.session.title, 'Updated While Booked');
  assert.equal(updatedWithBookings.body.session.seats.length, 3);
  const bookedSeat = updatedWithBookings.body.session.seats.find(
    (seat) => seat.seatNumber === 'S01',
  );
  const heldSeat = updatedWithBookings.body.session.seats.find(
    (seat) => seat.seatNumber === 'S02',
  );
  assert.equal(bookedSeat.status, 'booked');
  assert.equal(bookedSeat.paymentOrderId, 'booked-order');
  assert.equal(String(bookedSeat.bookedBy), administrator.user.id);
  assert.equal(heldSeat.status, 'pending_payment');
  assert.equal(heldSeat.paymentOrderId, 'pending-order');
  assert.equal(String(heldSeat.bookedBy), administrator.user.id);
});

test('admin can edit product details without replacing its image', async () => {
  const administrator = await registerUser('product-edit-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const product = await Product.create({
    name: 'Old Product',
    price: 100,
    category: 'Other',
    shortDescription: 'Old short description',
    description: 'Old description',
    image: 'https://example.com/product.png',
    stock: 5,
  });
  const response = await request(app)
    .put(`/api/admin/products/${product._id}`)
    .set({
      Authorization: `Bearer ${administrator.accessToken}`,
      Origin: 'http://localhost:5173',
    })
    .field('name', 'Updated Product')
    .field('price', '250')
    .field('mrp', '300')
    .field('category', 'Mood uplifters')
    .field('shortDescription', 'Updated short description')
    .field('description', 'Updated description')
    .field('additionalDescription', 'Additional product details')
    .field('stock', '12')
    .field('shippingLengthCm', '12')
    .field('shippingBreadthCm', '8')
    .field('shippingHeightCm', '4')
    .field('returnWindowDays', '3')
    .expect(200);
  assert.equal(response.body.product.name, 'Updated Product');
  assert.equal(response.body.product.mrp, 300);
  assert.equal(response.body.product.stock, 12);
  assert.equal(response.body.product.returnable, true);
  assert.equal(response.body.product.returnWindowDays, 3);
  assert.equal(
    response.body.product.additionalDescription,
    'Additional product details',
  );
  assert.equal(response.body.product.shippingLengthCm, 12);
  assert.equal(response.body.product.shippingBreadthCm, 8);
  assert.equal(response.body.product.shippingHeightCm, 4);
  assert.equal(response.body.product.image, 'https://example.com/product.png');

  await request(app)
    .put(`/api/admin/products/${product._id}`)
    .set({
      Authorization: `Bearer ${administrator.accessToken}`,
      Origin: 'http://localhost:5173',
    })
    .field('name', 'Updated Product')
    .field('price', '250')
    .field('mrp', '200')
    .field('category', 'Mood uplifters')
    .field('shortDescription', 'Updated short description')
    .field('description', 'Updated description')
    .field('stock', '12')
    .field('returnWindowDays', '3')
    .expect(400);
  assert.equal((await Product.findById(product._id)).mrp, 300);

  await request(app)
    .put(`/api/admin/products/${product._id}`)
    .set({
      Authorization: `Bearer ${administrator.accessToken}`,
      Origin: 'http://localhost:5173',
    })
    .field('name', 'Updated Product')
    .field('price', '250')
    .field('category', 'Mood uplifters')
    .field('shortDescription', 'Updated short description')
    .field('description', 'Updated description')
    .field('stock', '12')
    .field('returnWindowDays', '91')
    .expect(400);
  assert.equal((await Product.findById(product._id)).returnWindowDays, 3);

  await request(app)
    .put(`/api/admin/products/${product._id}`)
    .set({
      Authorization: 'Bearer ' + administrator.accessToken,
      Origin: 'http://localhost:5173',
    })
    .field('name', 'Updated Product')
    .field('price', '250')
    .field('category', 'Mood uplifters')
    .field('shortDescription', 'Updated short description')
    .field('description', 'Updated description')
    .field('stock', '12')
    .field('shippingLengthCm', '12')
    .expect(400);

  const nonReturnable = await request(app)
    .put(`/api/admin/products/${product._id}`)
    .set({
      Authorization: `Bearer ${administrator.accessToken}`,
      Origin: 'http://localhost:5173',
    })
    .field('name', 'Updated Product')
    .field('price', '250')
    .field('category', 'Mood uplifters')
    .field('shortDescription', 'Updated short description')
    .field('description', 'Updated description')
    .field('stock', '12')
    .field('returnable', 'false')
    .expect(200);
  assert.equal(nonReturnable.body.product.returnable, false);
  assert.equal(nonReturnable.body.product.returnWindowDays, null);
});

test('signed-in users can create and update product reviews without a purchase', async () => {
  const reviewer = await registerUser('product-review-customer@example.com');
  const product = await Product.create({
    name: 'Customer Review Product',
    price: 250,
    stock: 3,
  });
  const productUrl = `/api/products/${product._id}/reviews`;
  const authorization = {
    Authorization: `Bearer ${reviewer.accessToken}`,
  };

  await request(app)
    .put(productUrl)
    .field('rating', '4')
    .field('description', 'An unauthenticated review.')
    .expect(401);
  await request(app)
    .get(`${productUrl}/mine`)
    .set(authorization)
    .expect(200)
    .expect(({ body }) => assert.equal(body.review, null));
  await request(app)
    .get(productUrl)
    .expect(200)
    .expect(({ body }) => assert.equal(body.summary.reviewCount, 0));

  const firstReview = await request(app)
    .put(productUrl)
    .set(authorization)
    .field('rating', '4')
    .field('description', 'A lovely everyday fragrance.')
    .expect(200);
  assert.equal(firstReview.body.review.rating, 4);
  assert.equal(firstReview.body.review.user.name, 'Test User');
  assert.equal(firstReview.body.summary.averageRating, 4);
  assert.equal(firstReview.body.summary.reviewCount, 1);
  assert.equal((await Product.findById(product._id)).rating, 4);

  const publicReviews = await request(app)
    .get(productUrl)
    .expect(200);
  assert.equal(publicReviews.body.reviews[0].description, 'A lovely everyday fragrance.');

  const updatedReview = await request(app)
    .put(productUrl)
    .set(authorization)
    .field('rating', '2')
    .field('description', 'Updated feedback.')
    .expect(200);
  assert.equal(updatedReview.body.summary.averageRating, 2);
  assert.equal(updatedReview.body.summary.reviewCount, 1);
});

test('non-returnable products are disclosed and block returns for their orders', async () => {
  const customer = await registerUser('non-returnable-customer@example.com');
  const administrator = await registerUser('non-returnable-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const product = await Product.create({
    name: 'Final Sale Product',
    price: 250,
    stock: 1,
    returnable: false,
  });
  const details = await request(app)
    .get(`/api/products/${product._id}`)
    .expect(200);
  assert.equal(details.body.product.returnable, false);
  assert.equal(details.body.product.returnWindowDays, null);

  const customerHeaders = {
    Authorization: `Bearer ${customer.accessToken}`,
  };
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: product.price,
      quantity: 1,
      returnable: false,
      returnWindowDays: null,
    }],
    total: product.price,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'delivered',
    deliveredAt: new Date(),
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });
  const response = await request(app)
    .post(`/api/orders/${order._id}/return`)
    .set(customerHeaders)
    .send({ reason: 'Requesting an exception' })
    .expect(409);
  assert.equal(response.body.code, 'NON_RETURNABLE_ITEM');
  assert.equal((await Order.findById(order._id)).returnRequest.status, 'none');
});

test('admin class creation accepts up to 600 seats and rejects more', async () => {
  const administrator = await registerUser('class-seat-limit-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const headers = {
    Authorization: `Bearer ${administrator.accessToken}`,
    Origin: 'http://localhost:5173',
  };
  const sessionData = {
    title: 'Large Class',
    instructorName: 'Instructor',
    price: 250,
    startsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    durationMinutes: 45,
    seatCount: 600,
  };

  const response = await request(app)
    .post('/api/admin/classes')
    .set(headers)
    .send(sessionData)
    .expect(201);
  assert.equal(response.body.session.seats.length, 600);
  assert.equal(response.body.session.seats.at(-1).seatNumber, 'S600');

  await request(app)
    .post('/api/admin/classes')
    .set(headers)
    .send({ ...sessionData, title: 'Too Many Seats', seatCount: 601 })
    .expect(400);
});

test('admin can delete an upcoming class only when it has no held or booked seats', async () => {
  const administrator = await registerUser('class-delete-admin@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  const removable = await ClassSession.create({
    title: 'Removable Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{ seatNumber: 'S01', status: 'available' }],
  });
  const booked = await ClassSession.create({
    title: 'Booked Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{
      seatNumber: 'S01',
      status: 'booked',
      bookedBy: administrator.user.id,
    }],
  });
  const held = await ClassSession.create({
    title: 'Held Class',
    instructorName: 'Instructor',
    startsAt: new Date(Date.now() + 3 * 60 * 60 * 1000),
    price: 250,
    durationMinutes: 45,
    seats: [{
      seatNumber: 'S01',
      status: 'pending_payment',
      bookedBy: administrator.user.id,
      holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      paymentOrderId: 'held-payment-order',
    }],
  });
  const headers = {
    Authorization: `Bearer ${administrator.accessToken}`,
    Origin: 'http://localhost:5173',
  };

  await request(app)
    .delete(`/api/admin/classes/${booked._id}`)
    .set(headers)
    .expect(409);
  assert.ok(await ClassSession.exists({ _id: booked._id }));
  await request(app)
    .delete(`/api/admin/classes/${held._id}`)
    .set(headers)
    .expect(409);
  assert.ok(await ClassSession.exists({ _id: held._id }));

  await request(app)
    .delete(`/api/admin/classes/${removable._id}`)
    .set(headers)
    .expect(200);
  assert.equal(await ClassSession.exists({ _id: removable._id }), null);
});

test('admin product and order list endpoints return paginated results', async () => {
  const administrator = await registerUser('admin-pagination@example.com');
  await User.updateOne({ _id: administrator.user.id }, { $set: { role: 'admin' } });
  await Product.create(Array.from({ length: 23 }, (_, index) => ({
    name: `Pagination Product ${index}`,
    price: 100 + index,
    stock: 5,
    active: true,
  })));
  const address = {
    fullName: 'Test User',
    phone: '9876543210',
    line1: 'Test Road',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411001',
  };
  await Order.create(Array.from({ length: 12 }, (_, index) => ({
    user: administrator.user.id,
    items: [],
    total: 100 + index,
    shippingAddress: address,
  })));
  const headers = { Authorization: `Bearer ${administrator.accessToken}` };

  const products = await request(app)
    .get('/api/admin/products?page=2&limit=10')
    .set(headers)
    .expect(200);
  assert.equal(products.body.products.length, 10);
  assert.deepEqual(products.body.pagination, {
    page: 2,
    limit: 10,
    total: 23,
    pages: 3,
  });
  const matchingProducts = await request(app)
    .get('/api/admin/products?search=Pagination%20Product%2011')
    .set(headers)
    .expect(200);
  assert.equal(matchingProducts.body.pagination.total, 1);
  assert.equal(matchingProducts.body.products[0].name, 'Pagination Product 11');

  await Order.updateOne(
    { user: administrator.user.id, total: 100 },
    { $set: { status: 'delivered' } },
  );
  const orders = await request(app)
    .get('/api/admin/orders?page=2&limit=10')
    .set(headers)
    .expect(200);
  assert.equal(orders.body.orders.length, 2);
  assert.deepEqual(orders.body.pagination, {
    page: 2,
    limit: 10,
    total: 12,
    pages: 2,
  });
  assert.equal(orders.body.totalOrders, 12);

  const byName = await request(app)
    .get('/api/admin/orders?search=Test%20User')
    .set(headers)
    .expect(200);
  assert.equal(byName.body.pagination.total, 12);

  const deliveredOrders = await request(app)
    .get('/api/admin/orders?status=delivered')
    .set(headers)
    .expect(200);
  assert.equal(deliveredOrders.body.pagination.total, 1);
  assert.equal(deliveredOrders.body.orders[0].status, 'delivered');

  const pendingOrders = await request(app)
    .get('/api/admin/orders?status=pending')
    .set(headers)
    .expect(200);
  assert.equal(pendingOrders.body.pagination.total, 11);

  const byAmount = await request(app)
    .get('/api/admin/orders?search=10')
    .set(headers)
    .expect(200);
  assert.ok(byAmount.body.orders.some((order) => order.total === 105));

  const orderIdSuffix = String(byAmount.body.orders[0]._id).slice(-8);
  const byOrderId = await request(app)
    .get(`/api/admin/orders?search=${orderIdSuffix.slice(-4)}`)
    .set(headers)
    .expect(200);
  assert.ok(
    byOrderId.body.orders.some(
      (order) => String(order._id).slice(-8) === orderIdSuffix,
    ),
  );
});

test('admin order status cannot be moved backwards', async () => {
  const customer = await registerUser('order-status-customer@example.com');
  const administrator = await registerUser('order-status-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const order = await Order.create({
    user: customer.user.id,
    items: [],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'shipped',
  });
  const headers = {
    Authorization: `Bearer ${administrator.accessToken}`,
  };

  await request(app)
    .patch(`/api/orders/${order._id}/status`)
    .set(headers)
    .send({ status: 'pending' })
    .expect(409);
  assert.equal((await Order.findById(order._id)).status, 'shipped');

  const delivered = await request(app)
    .patch(`/api/orders/${order._id}/status`)
    .set(headers)
    .send({ status: 'delivered' })
    .expect(200);
  assert.equal(delivered.body.order.status, 'delivered');
});

test('customers may cancel eligible orders within six hours and stock is restored once', async () => {
  const customer = await registerUser('order-cancel-customer@example.com');
  const product = await Product.create({
    name: 'Cancellation Test Product',
    price: 250,
    stock: 3,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{ product: product._id, name: product.name, price: 250, quantity: 2 }],
    total: 500,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cod',
    status: 'processing',
  });
  const headers = { Authorization: `Bearer ${customer.accessToken}` };

  const cancelled = await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set(headers)
    .expect(200);
  assert.equal(cancelled.body.order.status, 'cancelled');
  assert.ok(cancelled.body.order.inventoryReleasedAt);
  assert.equal((await Product.findById(product._id)).stock, 5);

  await request(app)
    .post(`/api/orders/${order._id}/cancel`)
    .set(headers)
    .expect(409);
  assert.equal((await Product.findById(product._id)).stock, 5);

  const expiredOrder = await Order.create({
    user: customer.user.id,
    items: [{ product: product._id, name: product.name, price: 250, quantity: 1 }],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cod',
    status: 'processing',
    createdAt: new Date(Date.now() - 7 * 60 * 60 * 1000),
  });
  await request(app)
    .post(`/api/orders/${expiredOrder._id}/cancel`)
    .set(headers)
    .expect(409);
  assert.equal((await Product.findById(product._id)).stock, 5);

  const paidOrder = await Order.create({
    user: customer.user.id,
    items: [{ product: product._id, name: product.name, price: 250, quantity: 1 }],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
  });
  await Product.updateOne({ _id: product._id }, { $inc: { stock: -1 } });
  const paidCancellation = await request(app)
    .post(`/api/orders/${paidOrder._id}/cancel`)
    .set(headers)
    .expect(200);
  assert.equal(paidCancellation.body.order.status, 'cancelled');
  assert.equal(paidCancellation.body.order.paymentStatus, 'paid');
  assert.match(
    paidCancellation.body.order.statusHistory.at(-1).note,
    /refund must be handled manually/i,
  );
  assert.equal((await Product.findById(product._id)).stock, 5);
});

test('customers cannot change order addresses through My Orders', async () => {
  const customer = await registerUser('order-address-change@example.com');
  const order = await Order.create({
    user: customer.user.id,
    items: [],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Old Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'processing',
  });
  const headers = { Authorization: `Bearer ${customer.accessToken}` };
  await request(app)
    .patch(`/api/orders/${order._id}/address`)
    .set(headers)
    .send({ shippingAddress: order.shippingAddress })
    .expect(404);
});

test('admin can cancel paid Cashfree orders and a late success does not restore stock twice', async () => {
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-cashfree-webhook-secret';
  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /\/refunds$/);
    const body = JSON.parse(options.body);
    assert.equal(body.refund_amount, 600);
    assert.ok(options.headers['x-idempotency-key']);
    return new Response(
      JSON.stringify({
        refund_status: 'SUCCESS',
        cf_refund_id: 'cf-refund-123',
      }),
      { status: 200 },
    );
  };
  const customer = await registerUser('paid-cancel-customer@example.com');
  const administrator = await registerUser('order-cancel-admin@example.com');
  const adminHeaders = {
    Authorization: `Bearer ${administrator.accessToken}`,
  };
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const product = await Product.create({
    name: 'Paid Cancellation Product',
    price: 300,
    stock: 3,
  });
  const address = {
    fullName: 'Test User',
    phone: '9876543210',
    line1: 'Test Road',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411001',
  };
  const order = await Order.create({
    user: customer.user.id,
    items: [{ product: product._id, name: product.name, price: 300, quantity: 2 }],
    total: 600,
    shippingAddress: address,
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });

  const cancelled = await request(app)
    .post(`/api/admin/orders/${order._id}/cancel`)
    .set({ Authorization: `Bearer ${administrator.accessToken}` })
    .expect(200);
  assert.equal(cancelled.body.order.status, 'cancelled');
  assert.equal(cancelled.body.order.paymentStatus, 'refunded');
  assert.equal(cancelled.body.order.refund.status, 'success');
  assert.match(
    cancelled.body.order.statusHistory.at(-1).note,
    /cashfree refund success/i,
  );
  const adminOrderList = await request(app)
    .get('/api/admin/orders')
    .set(adminHeaders)
    .expect(200);
  const auditedOrder = adminOrderList.body.orders.find(
    (listedOrder) => listedOrder._id === String(order._id),
  );
  assert.equal(
    auditedOrder.statusHistory.at(-1).by.name,
    administrator.user.name,
  );
  assert.equal((await Product.findById(product._id)).stock, 5);

  const retryProduct = await Product.create({
    name: 'Refund Retry Product',
    price: 300,
    stock: 2,
  });
  const retryOrder = await Order.create({
    user: customer.user.id,
    items: [{ product: retryProduct._id, name: retryProduct.name, price: 300, quantity: 1 }],
    total: 300,
    shippingAddress: address,
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ message: 'Provider unavailable' }), {
      status: 503,
    });
  await request(app)
    .post(`/api/admin/orders/${retryOrder._id}/cancel`)
    .set(adminHeaders)
    .expect(502);
  const failedRefund = await Order.findById(retryOrder._id);
  assert.equal(failedRefund.status, 'paid');
  assert.equal(failedRefund.refund.status, 'failed');
  const retryKey = failedRefund.refund.idempotencyKey;
  assert.equal((await Product.findById(retryProduct._id)).stock, 2);

  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers['x-idempotency-key'], retryKey);
    return new Response(
      JSON.stringify({
        refund_status: 'PENDING',
        cf_refund_id: 'cf-refund-retry',
      }),
      { status: 200 },
    );
  };
  const retriedCancellation = await request(app)
    .post(`/api/admin/orders/${retryOrder._id}/cancel`)
    .set(adminHeaders)
    .expect(200);
  assert.equal(retriedCancellation.body.order.status, 'cancelled');
  assert.equal(retriedCancellation.body.order.refund.status, 'pending');
  assert.equal((await Product.findById(retryProduct._id)).stock, 3);

  async function sendWebhook(providerOrderId, paymentStatus, paymentId) {
    const timestamp = String(Date.now());
    const payload = JSON.stringify({
      data: {
        order: { order_id: providerOrderId },
        payment: { payment_status: paymentStatus, cf_payment_id: paymentId },
      },
    });
    const signature = crypto
      .createHmac('sha256', process.env.CASHFREE_CLIENT_SECRET)
      .update(timestamp + payload)
      .digest('base64');
    await request(app)
      .post('/api/orders/cashfree/webhook')
      .set('content-type', 'application/json')
      .set('x-webhook-timestamp', timestamp)
      .set('x-webhook-signature', signature)
      .send(payload)
      .expect(200);
  }
  try {
    const refundTimestamp = String(Date.now());
    const refundPayload = JSON.stringify({
      type: 'REFUND_STATUS_WEBHOOK',
      data: {
        order: { order_id: retryOrder.payment.providerOrderId },
        refund: {
          refund_id: retriedCancellation.body.order.refund.refundId,
          cf_refund_id: 'cf-refund-retry',
          refund_status: 'SUCCESS',
        },
      },
    });
    const refundSignature = crypto
      .createHmac('sha256', process.env.CASHFREE_CLIENT_SECRET)
      .update(refundTimestamp + refundPayload)
      .digest('base64');
    await request(app)
      .post('/api/orders/cashfree/webhook')
      .set('content-type', 'application/json')
      .set('x-webhook-timestamp', refundTimestamp)
      .set('x-webhook-signature', refundSignature)
      .send(refundPayload)
      .expect(200);
    assert.equal(
      (await Order.findById(retryOrder._id)).paymentStatus,
      'refunded',
    );

    await Product.updateOne({ _id: product._id }, { $inc: { stock: -1 } });
    const failedOrder = await Order.create({
      user: customer.user.id,
      items: [{ product: product._id, name: product.name, price: 300, quantity: 1 }],
      total: 300,
      shippingAddress: address,
      paymentMethod: 'cashfree',
      paymentStatus: 'pending',
      status: 'pending',
      payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
    });
    await request(app)
      .post(`/api/orders/${failedOrder._id}/cancel`)
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    await sendWebhook(failedOrder.payment.providerOrderId, 'FAILED', 'failed-id');
    assert.equal((await Product.findById(product._id)).stock, 5);

    await Product.updateOne({ _id: product._id }, { $inc: { stock: -1 } });
    const pendingOrder = await Order.create({
      user: customer.user.id,
      items: [{ product: product._id, name: product.name, price: 300, quantity: 1 }],
      total: 300,
      shippingAddress: address,
      paymentMethod: 'cashfree',
      paymentStatus: 'pending',
      status: 'pending',
      payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
    });
    await request(app)
      .post(`/api/orders/${pendingOrder._id}/cancel`)
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    await sendWebhook(
      pendingOrder.payment.providerOrderId,
      'SUCCESS',
      'late-payment-id',
    );
    const latePaidOrder = await Order.findById(pendingOrder._id);
    assert.equal(latePaidOrder.status, 'cancelled');
    assert.equal(latePaidOrder.paymentStatus, 'paid');
    assert.match(latePaidOrder.statusHistory.at(-1).note, /refund manually/i);
    assert.equal((await Product.findById(product._id)).stock, 5);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined)
      delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('product return windows are shown in details and all items must remain eligible for a return', async () => {
  const customer = await registerUser('product-return-window-customer@example.com');
  const oneDayProduct = await Product.create({
    name: 'One Day Return Product',
    price: 100,
    returnWindowDays: 1,
  });
  const fiveDayProduct = await Product.create({
    name: 'Five Day Return Product',
    price: 100,
    returnWindowDays: 5,
  });
  const noPolicyProduct = await Product.create({
    name: 'No Return Policy Product',
    price: 100,
  });
  const customerHeaders = {
    Authorization: `Bearer ${customer.accessToken}`,
  };
  const createDeliveredOrder = (products, deliveredDaysAgo) =>
    Order.create({
      user: customer.user.id,
      items: products.map((product) => ({
        product: product._id,
        name: product.name,
        price: product.price,
        quantity: 1,
        returnable: product.returnable !== false &&
          Number.isInteger(product.returnWindowDays),
        returnWindowDays: product.returnWindowDays,
      })),
      total: products.reduce((sum, product) => sum + product.price, 0),
      shippingAddress: {
        fullName: 'Test User',
        phone: '9876543210',
        line1: 'Test Road',
        city: 'Pune',
        state: 'Maharashtra',
        postalCode: '411001',
      },
      paymentMethod: 'cashfree',
      paymentStatus: 'paid',
      status: 'delivered',
      deliveredAt: new Date(Date.now() - deliveredDaysAgo * 24 * 60 * 60 * 1000),
      payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
    });

  const productDetails = await request(app)
    .get(`/api/products/${fiveDayProduct._id}`)
    .expect(200);
  assert.equal(productDetails.body.product.returnWindowDays, 5);
  const noPolicyDetails = await request(app)
    .get(`/api/products/${noPolicyProduct._id}`)
    .expect(200);
  assert.equal(noPolicyDetails.body.product.returnable, false);
  assert.equal(noPolicyDetails.body.product.returnWindowDays, null);

  const mixedOrder = await createDeliveredOrder(
    [oneDayProduct, fiveDayProduct],
    2,
  );
  await request(app)
    .post(`/api/orders/${mixedOrder._id}/return`)
    .set(customerHeaders)
    .send({ reason: 'One item is outside its return window' })
    .expect(409);

  const noPolicyOrder = await createDeliveredOrder([noPolicyProduct], 0);
  const noPolicyReturn = await request(app)
    .post(`/api/orders/${noPolicyOrder._id}/return`)
    .set(customerHeaders)
    .send({ reason: 'Item has no return policy' })
    .expect(409);
  assert.equal(noPolicyReturn.body.code, 'NON_RETURNABLE_ITEM');

  const fiveDayOrder = await createDeliveredOrder([fiveDayProduct], 4);
  await request(app)
    .post(`/api/orders/${fiveDayOrder._id}/return`)
    .set(customerHeaders)
    .send({ reason: 'Within the product return window' })
    .expect(201);
});

test('customers may request an in-window return and Admin refunds after receipt', async () => {
  const customer = await registerUser('return-customer@example.com');
  const administrator = await registerUser('return-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const customerHeaders = {
    Authorization: `Bearer ${customer.accessToken}`,
  };
  const adminHeaders = {
    Authorization: `Bearer ${administrator.accessToken}`,
  };
  const product = await Product.create({
    name: 'Returnable Product',
    price: 250,
    stock: 1,
    returnable: true,
    returnWindowDays: 2,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 250,
      quantity: 1,
      returnable: true,
      returnWindowDays: 2,
    }],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'delivered',
    deliveredAt: new Date(),
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });
  const expired = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 250,
      quantity: 1,
      returnable: true,
      returnWindowDays: 2,
    }],
    total: 250,
    shippingAddress: order.shippingAddress,
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'delivered',
    deliveredAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-cashfree-secret';
  try {
    await request(app)
      .post(`/api/orders/${expired._id}/return`)
      .set(customerHeaders)
      .send({ reason: 'Too late' })
      .expect(409);
    const requested = await request(app)
      .post(`/api/orders/${order._id}/return`)
      .set(customerHeaders)
      .send({ reason: 'Item arrived damaged' })
      .expect(201);
    assert.equal(requested.body.order.returnRequest.status, 'requested');
    await request(app)
      .patch(`/api/admin/orders/${order._id}/return`)
      .set(adminHeaders)
      .send({ status: 'approved' })
      .expect(200);
    globalThis.fetch = async (url, options) => {
      assert.match(String(url), /\/refunds$/);
      assert.equal(JSON.parse(options.body).refund_amount, 250);
      return new Response(
        JSON.stringify({
          refund_status: 'SUCCESS',
          cf_refund_id: 'cf-return-refund',
        }),
        { status: 200 },
      );
    };
    const received = await request(app)
      .patch(`/api/admin/orders/${order._id}/return`)
      .set(adminHeaders)
      .send({ status: 'received' })
      .expect(200);
    assert.equal(received.body.order.returnRequest.status, 'refunded');
    assert.equal(received.body.order.paymentStatus, 'refunded');
    assert.equal(received.body.order.refund.reason, 'customer_return');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined)
      delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
  }
});

test('Shiprocket tracking webhook records delivery and missing setup fails clearly', async () => {
  const administrator = await registerUser('shiprocket-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const adminHeaders = {
    Authorization: `Bearer ${administrator.accessToken}`,
  };
  const product = await Product.create({
    name: 'Shiprocket Product',
    price: 250,
    stock: 1,
  });
  const order = await Order.create({
    user: administrator.user.id,
    items: [{ product: product._id, name: product.name, price: 250, quantity: 1 }],
    total: 250,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'shipped',
    tracking: { trackingNumber: 'SR-TEST-AWB' },
    payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
  });
  const originalWebhookToken = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  const originalPickupCode = process.env.SHIPROCKET_PICKUP_POSTCODE;
  const originalEmail = process.env.SHIPROCKET_EMAIL;
  const originalPassword = process.env.SHIPROCKET_PASSWORD;
  const originalPickupLocation = process.env.SHIPROCKET_PICKUP_LOCATION;
  process.env.SHIPROCKET_WEBHOOK_TOKEN = 'test-webhook-token';
  process.env.SHIPROCKET_PICKUP_POSTCODE = '';
  process.env.SHIPROCKET_EMAIL = '';
  process.env.SHIPROCKET_PASSWORD = '';
  process.env.SHIPROCKET_PICKUP_LOCATION = '';
  try {
    await request(app)
      .post('/api/courier-updates')
      .set('x-api-key', 'test-webhook-token')
      .send({ awb: 'SR-TEST-AWB', current_status: 'PICKUP SCHEDULED' })
      .expect(200);
    const pickupScheduled = await Order.findById(order._id);
    assert.equal(pickupScheduled.shipping.shipmentStatus, 'pickup');

    await request(app)
      .post('/api/courier-updates')
      .set('x-api-key', 'test-webhook-token')
      .send({ awb: 'SR-TEST-AWB', current_status: 'IN TRANSIT' })
      .expect(200);
    const inTransit = await Order.findById(order._id);
    assert.equal(inTransit.shipping.shipmentStatus, 'in_transit');

    await request(app)
      .post('/api/courier-updates')
      .set('x-api-key', 'test-webhook-token')
      .send({ awb: 'SR-TEST-AWB', current_status: 'OUT FOR DELIVERY' })
      .expect(200);
    const outForDelivery = await Order.findById(order._id);
    assert.equal(outForDelivery.status, 'shipped');
    assert.equal(outForDelivery.deliveredAt, null);
    await request(app)
      .post('/api/courier-updates')
      .set('x-api-key', 'test-webhook-token')
      .send({ awb: 'SR-TEST-AWB', current_status: 'DELIVERED' })
      .expect(200);
    const delivered = await Order.findById(order._id);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.shipping.shipmentStatus, 'delivered');
    assert.ok(delivered.deliveredAt);
    assert.match(delivered.statusHistory.at(-1).note, /Shiprocket tracking update/);
    const returnOrder = await Order.create({
      user: administrator.user.id,
      items: [{ product: product._id, name: product.name, price: 250, quantity: 1 }],
      total: 250,
      shippingAddress: order.shippingAddress,
      paymentMethod: 'cashfree',
      paymentStatus: 'paid',
      status: 'shipped',
      tracking: { trackingNumber: 'SR-TEST-RTO' },
      payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
    });
    await request(app)
      .post('/api/courier-updates')
      .set('x-api-key', 'test-webhook-token')
      .send({ awb: 'SR-TEST-RTO', current_status: 'RTO INITIATED' })
      .expect(200);
    const rto = await Order.findById(returnOrder._id);
    assert.equal(rto.shipping.shipmentStatus, 'rto');
    assert.equal(rto.status, 'shipped');
    const shipmentOrder = await Order.create({
      user: administrator.user.id,
      items: [{ product: product._id, name: product.name, price: 250, quantity: 1 }],
      total: 250,
      shippingAddress: order.shippingAddress,
      paymentMethod: 'cashfree',
      paymentStatus: 'paid',
      status: 'processing',
      payment: { providerOrderId: `DV${new mongoose.Types.ObjectId()}` },
    });
    await request(app)
      .post(`/api/admin/orders/${shipmentOrder._id}/shipment`)
      .set(adminHeaders)
      .send({ weight: 0.5, length: 10, breadth: 10, height: 10, courierId: 1 })
      .expect(503);
  } finally {
    if (originalWebhookToken === undefined) delete process.env.SHIPROCKET_WEBHOOK_TOKEN;
    else process.env.SHIPROCKET_WEBHOOK_TOKEN = originalWebhookToken;
    if (originalPickupCode === undefined) delete process.env.SHIPROCKET_PICKUP_POSTCODE;
    else process.env.SHIPROCKET_PICKUP_POSTCODE = originalPickupCode;
    if (originalEmail === undefined) delete process.env.SHIPROCKET_EMAIL;
    else process.env.SHIPROCKET_EMAIL = originalEmail;
    if (originalPassword === undefined) delete process.env.SHIPROCKET_PASSWORD;
    else process.env.SHIPROCKET_PASSWORD = originalPassword;
    if (originalPickupLocation === undefined) delete process.env.SHIPROCKET_PICKUP_LOCATION;
    else process.env.SHIPROCKET_PICKUP_LOCATION = originalPickupLocation;
  }
});

test('public product delivery checks return availability and the courier ETA', async () => {
  const product = await Product.create({
    name: 'Delivery Check Product',
    price: 250,
    stock: 3,
    shippingWeightKg: 0.35,
  });
  const originalFetch = globalThis.fetch;
  const originalPickupPostcode = process.env.SHIPROCKET_PICKUP_POSTCODE;
  const originalShiprocketEmail = process.env.SHIPROCKET_EMAIL;
  const originalShiprocketPassword = process.env.SHIPROCKET_PASSWORD;
  let available = true;
  let serviceabilityUrl;
  process.env.SHIPROCKET_PICKUP_POSTCODE = '411001';
  process.env.SHIPROCKET_EMAIL = 'product-delivery-quote@example.test';
  process.env.SHIPROCKET_PASSWORD = 'test-shiprocket-password';
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/login'))
      return Response.json({ token: 'test-product-delivery-token' });
    if (String(url).includes('/courier/serviceability/')) {
      serviceabilityUrl = new URL(String(url));
      return Response.json({
        data: {
          available_courier_companies: available
            ? [
                {
                  courier_company_id: 7,
                  rate: 50,
                  estimated_delivery_days: '3',
                  etd: '2026-12-04',
                },
              ]
            : [],
        },
      });
    }
    throw new Error(`Unexpected Shiprocket request: ${url}`);
  };
  try {
    const availableResponse = await request(app)
      .get(`/api/products/${product._id}/delivery?postalCode=411001`)
      .expect(200);
    assert.equal(availableResponse.body.available, true);
    assert.equal(availableResponse.body.estimatedDate, '2026-12-04');
    assert.equal(availableResponse.body.estimatedDays, '3');
    assert.equal(serviceabilityUrl.searchParams.get('delivery_postcode'), '411001');
    assert.equal(serviceabilityUrl.searchParams.get('weight'), '0.35');

    available = false;
    const unavailableResponse = await request(app)
      .get(`/api/products/${product._id}/delivery?postalCode=000000`)
      .expect(400);
    assert.equal(unavailableResponse.body.code, 'INVALID_POSTAL_CODE');
    const noCourierResponse = await request(app)
      .get(`/api/products/${product._id}/delivery?postalCode=411002`)
      .expect(200);
    assert.equal(noCourierResponse.body.available, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPickupPostcode === undefined)
      delete process.env.SHIPROCKET_PICKUP_POSTCODE;
    else process.env.SHIPROCKET_PICKUP_POSTCODE = originalPickupPostcode;
    if (originalShiprocketEmail === undefined)
      delete process.env.SHIPROCKET_EMAIL;
    else process.env.SHIPROCKET_EMAIL = originalShiprocketEmail;
    if (originalShiprocketPassword === undefined)
      delete process.env.SHIPROCKET_PASSWORD;
    else process.env.SHIPROCKET_PASSWORD = originalShiprocketPassword;
  }
});

test('Cashfree product checkout creates an order only after successful payment', async () => {
  const customer = await registerUser('product-payment-checkout@example.com');
  const product = await Product.create({
    name: 'Deferred Order Product',
    price: 250,
    stock: 3,
    shippingWeightKg: 0.35,
    shippingLengthCm: 10,
    shippingBreadthCm: 8,
    shippingHeightCm: 4,
    returnWindowDays: 5,
  });
  const address = {
    fullName: 'Test User',
    phone: '9876543210',
    line1: 'Test Road',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411001',
  };
  const originalFetch = globalThis.fetch;
  const originalClientId = process.env.CASHFREE_CLIENT_ID;
  const originalClientSecret = process.env.CASHFREE_CLIENT_SECRET;
  const originalPickupPostcode = process.env.SHIPROCKET_PICKUP_POSTCODE;
  const originalShiprocketEmail = process.env.SHIPROCKET_EMAIL;
  const originalShiprocketPassword = process.env.SHIPROCKET_PASSWORD;
  let serviceabilityUrl;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-cashfree-webhook-secret';
  process.env.SHIPROCKET_PICKUP_POSTCODE = '411001';
  process.env.SHIPROCKET_EMAIL = 'checkout-quote@example.test';
  process.env.SHIPROCKET_PASSWORD = 'test-shiprocket-password';
  let availableCouriers = [
    {
      courier_company_id: 7,
      courier_name: 'Lowest Cost Courier',
      rate: 25,
      estimated_delivery_days: '6',
      etd: '2026-11-19',
    },
    {
      courier_company_id: 8,
      courier_name: 'Fastest Courier',
      rate: 50,
      estimated_delivery_days: '2',
      etd: '2026-11-15',
    },
    {
      courier_company_id: 9,
      courier_name: 'Middle Courier',
      rate: 40,
      estimated_delivery_days: '3',
    },
    {
      courier_company_id: 10,
      courier_name: 'Premium Express Courier',
      rate: 60,
      estimated_delivery_days: '2',
      etd: '2026-11-15',
    },
  ];
  let cashfreeCreateAmount;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/auth/login'))
      return Response.json({ token: 'test-checkout-shiprocket-token' });
    if (String(url).includes('/courier/serviceability/')) {
      serviceabilityUrl = new URL(String(url));
      return Response.json({
        data: {
          available_courier_companies: availableCouriers,
        },
      });
    }
    if (String(url).endsWith('/payments'))
      return new Response(
        JSON.stringify([
          {
            payment_status: 'SUCCESS',
            payment_amount: cashfreeCreateAmount,
            cf_payment_id: 'successful-payment',
          },
        ]),
        { status: 200 },
      );
    const body = JSON.parse(options.body);
    cashfreeCreateAmount = body.order_amount;
    return new Response(
      JSON.stringify({
        order_id: body.order_id,
        payment_session_id: 'deferred-order-payment-session',
      }),
      { status: 200 },
    );
  };
  async function sendWebhook(providerOrderId, paymentStatus, paymentId) {
    const timestamp = String(Date.now());
    const payload = JSON.stringify({
      data: {
        order: { order_id: providerOrderId },
        payment: {
          payment_status: paymentStatus,
          cf_payment_id: paymentId,
        },
      },
    });
    const signature = crypto
      .createHmac('sha256', process.env.CASHFREE_CLIENT_SECRET)
      .update(timestamp + payload)
      .digest('base64');
    await request(app)
      .post('/api/orders/cashfree/webhook')
      .set('content-type', 'application/json')
      .set('x-webhook-timestamp', timestamp)
      .set('x-webhook-signature', signature)
      .send(payload)
      .expect(200);
  }
  try {
    await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cod',
      })
      .expect(400);
    assert.equal((await Product.findById(product._id)).stock, 3);
    assert.equal(await ProductPaymentAttempt.countDocuments(), 0);

    const productWithoutWeight = await Product.create({
      name: 'Product Without Checkout Weight',
      price: 100,
      stock: 1,
    });
    await request(app)
      .post('/api/orders/shipping-quotes')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: productWithoutWeight._id.toString(), quantity: 1 }],
        shippingAddress: address,
      })
      .expect(400)
      .expect(({ body }) => {
        assert.equal(body.code, 'SHIPPING_WEIGHT_REQUIRED');
        assert.match(body.message, /Admin → Products/);
      });

    const shippingQuote = await request(app)
      .post('/api/orders/shipping-quotes')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
      })
      .expect(200);
    assert.deepEqual(
      shippingQuote.body.couriers.map((courier) => courier.id),
      [8],
    );
    assert.equal(serviceabilityUrl.searchParams.get('weight'), '0.35');
    assert.equal(serviceabilityUrl.searchParams.get('length'), '10');
    assert.equal(serviceabilityUrl.searchParams.get('breadth'), '8');
    assert.equal(serviceabilityUrl.searchParams.get('height'), '4');
    assert.deepEqual(shippingQuote.body.couriers[0].badges, ['Fastest']);
    assert.deepEqual(
      shippingQuote.body.couriers.map((courier) => courier.estimatedDays),
      ['2'],
    );
    assert.deepEqual(
      shippingQuote.body.couriers.map((courier) => courier.estimatedDate),
      ['2026-11-15'],
    );

    await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
      })
      .expect(400)
      .expect(({ body }) => assert.equal(body.code, 'SHIPPING_OPTION_REQUIRED'));
    assert.equal((await Product.findById(product._id)).stock, 3);

    await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 51,
      })
      .expect(409)
      .expect(({ body }) => assert.equal(body.code, 'SHIPPING_QUOTE_CHANGED'));
    assert.equal((await Product.findById(product._id)).stock, 3);

    const checkout = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
      })
      .expect(201);
    assert.equal(cashfreeCreateAmount, 300);
    assert.ok(checkout.body.attemptId);
    assert.equal(checkout.body.order, undefined);
    assert.match(
      checkout.body.payment.returnUrl,
      new RegExp(`/orders\\?payment=return&order_id=${checkout.body.attemptId}$`),
    );
    assert.equal(
      checkout.body.payment.paymentSessionId,
      'deferred-order-payment-session',
    );
    assert.equal(await Order.countDocuments({ user: customer.user.id }), 0);
    assert.equal((await Product.findById(product._id)).stock, 2);

    const attempt = await ProductPaymentAttempt.findById(
      checkout.body.attemptId,
    );
    assert.ok(attempt);
    assert.equal(attempt.items[0].returnWindowDays, 5);
    assert.equal(attempt.items[0].returnable, true);
    assert.equal(attempt.items[0].shippingWeightKg, 0.35);
    assert.equal(attempt.items[0].shippingLengthCm, 10);
    assert.equal(attempt.subtotal, 250);
    assert.equal(attempt.shippingCost, 50);
    assert.equal(attempt.total, 300);
    assert.equal(attempt.shippingCourier.id, 8);
    await sendWebhook(attempt.providerOrderId, 'FAILED', 'failed-product-payment');
    assert.equal(await Order.countDocuments({ user: customer.user.id }), 0);
    assert.equal((await Product.findById(product._id)).stock, 3);
    assert.equal((await ProductPaymentAttempt.findById(attempt._id)).status, 'failed');

    await Coupon.create({
      code: 'SAVE10',
      description: 'Checkout test offer',
      discountType: 'percent',
      value: 10,
      maxDiscountAmount: 10,
      minimumOrderAmount: 200,
      usageLimit: 1,
    });
    const couponSearch = await request(app)
      .post('/api/orders/coupons/search')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({
        search: 'SAVE',
        items: [{ product: product._id.toString(), quantity: 1 }],
      })
      .expect(200);
    assert.equal(couponSearch.body.coupons[0].discountAmount, 10);
    const couponValidation = await request(app)
      .post('/api/orders/coupons/validate')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({
        code: 'save10',
        items: [{ product: product._id.toString(), quantity: 1 }],
      })
      .expect(200);
    assert.equal(couponValidation.body.coupon.discountAmount, 10);

    const failedCouponCheckout = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.accessToken}`)
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
        couponCode: 'SAVE10',
      })
      .expect(201);
    const failedCouponAttempt = await ProductPaymentAttempt.findById(
      failedCouponCheckout.body.attemptId,
    );
    assert.equal((await Coupon.findOne({ code: 'SAVE10' })).reservedCount, 1);
    await sendWebhook(
      failedCouponAttempt.providerOrderId,
      'FAILED',
      'failed-coupon-payment',
    );
    assert.equal((await Coupon.findOne({ code: 'SAVE10' })).reservedCount, 0);

    const nextCheckout = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 8,
        shippingRate: 50,
        couponCode: 'SAVE10',
      })
      .expect(201);
    assert.equal(cashfreeCreateAmount, 290);
    const paidAttempt = await ProductPaymentAttempt.findById(
      nextCheckout.body.attemptId,
    );
    assert.equal(paidAttempt.discountAmount, 10);
    assert.equal(paidAttempt.total, 290);
    const verification = await request(app)
      .post(`/api/orders/${paidAttempt._id}/verify-payment`)
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    assert.equal(verification.body.paymentStatus, 'paid');
    assert.ok(verification.body.order);
    await sendWebhook(paidAttempt.providerOrderId, 'SUCCESS', 'successful-payment');
    await sendWebhook(paidAttempt.providerOrderId, 'SUCCESS', 'successful-payment');

    const orders = await Order.find({ user: customer.user.id });
    assert.equal(orders.length, 1);
    assert.equal(orders[0].paymentStatus, 'paid');
    assert.equal(orders[0].status, 'paid');
    assert.equal(orders[0].subtotal, 250);
    assert.equal(orders[0].discountAmount, 10);
    assert.equal(orders[0].coupon.code, 'SAVE10');
    assert.equal(orders[0].shippingCost, 50);
    assert.equal(orders[0].total, 290);
    const redeemedCoupon = await Coupon.findOne({ code: 'SAVE10' });
    assert.equal(redeemedCoupon.reservedCount, 0);
    assert.equal(redeemedCoupon.redeemedCount, 1);
    assert.equal(orders[0].shipping.selectedCourierId, 8);
    assert.equal(orders[0].shipping.quotedRate, 50);
    assert.equal(orders[0].items[0].returnWindowDays, 5);
    assert.equal(orders[0].items[0].returnable, true);
    assert.equal(orders[0].items[0].shippingWeightKg, 0.35);
    assert.equal(orders[0].items[0].shippingHeightCm, 4);
    assert.equal((await Product.findById(product._id)).stock, 2);
    assert.equal(
      (await ProductPaymentAttempt.findById(paidAttempt._id)).status,
      'order_created',
    );

    availableCouriers = [];
    const unavailableQuote = await request(app)
      .post('/api/orders/shipping-quotes')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: product._id.toString(), quantity: 1 }],
        shippingAddress: address,
      })
      .expect(200);
    assert.deepEqual(unavailableQuote.body.couriers, []);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalClientId === undefined) delete process.env.CASHFREE_CLIENT_ID;
    else process.env.CASHFREE_CLIENT_ID = originalClientId;
    if (originalClientSecret === undefined)
      delete process.env.CASHFREE_CLIENT_SECRET;
    else process.env.CASHFREE_CLIENT_SECRET = originalClientSecret;
    if (originalPickupPostcode === undefined)
      delete process.env.SHIPROCKET_PICKUP_POSTCODE;
    else process.env.SHIPROCKET_PICKUP_POSTCODE = originalPickupPostcode;
    if (originalShiprocketEmail === undefined)
      delete process.env.SHIPROCKET_EMAIL;
    else process.env.SHIPROCKET_EMAIL = originalShiprocketEmail;
    if (originalShiprocketPassword === undefined)
      delete process.env.SHIPROCKET_PASSWORD;
    else process.env.SHIPROCKET_PASSWORD = originalShiprocketPassword;
  }
});

test('expired unpaid product payment reservations restore inventory without creating orders', async () => {
  const customer = await registerUser('expired-product-payment@example.com');
  const product = await Product.create({
    name: 'Expired Reservation Product',
    price: 200,
    stock: 1,
  });
  const attempt = await ProductPaymentAttempt.create({
    user: customer.user.id,
    items: [{ product: product._id, name: product.name, price: 200, quantity: 1 }],
    total: 200,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    providerOrderId: `DV${crypto.randomBytes(16).toString('hex')}`,
    paymentSessionId: 'expired-payment-session',
    expiresAt: new Date(Date.now() - 1000),
  });
  await Product.updateOne({ _id: product._id }, { $inc: { stock: -1 } });
  const {
    createOrderForPaidAttempt,
    releaseExpiredProductPaymentAttempts,
  } = await import('../src/services/productPaymentService.js');
  await releaseExpiredProductPaymentAttempts();
  await releaseExpiredProductPaymentAttempts();
  const expired = await ProductPaymentAttempt.findById(attempt._id);
  assert.equal(expired.status, 'expired');
  assert.ok(expired.inventoryReleasedAt);
  assert.equal((await Product.findById(product._id)).stock, 1);
  assert.equal(await Order.countDocuments({ user: customer.user.id }), 0);

  const recoveredOrder = await createOrderForPaidAttempt(
    expired,
    'late-successful-payment',
  );
  assert.ok(recoveredOrder);
  assert.equal(recoveredOrder.paymentStatus, 'paid');
  assert.equal((await Product.findById(product._id)).stock, 0);
});

test('sub-admins manage only their own appointment services', async () => {
  const first = await registerUser('service-manager@example.com');
  const activeSubscription = {
    planKey: 'starter',
    planName: 'Starter',
    amount: 499,
    serviceLimit: 3,
    sessionLimit: 2,
    billingMode: 'manual',
    status: 'active',
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
  };
  await User.updateOne(
    { _id: first.user.id },
    { $set: { role: 'sub_admin', subscription: activeSubscription } },
  );
  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  startsAt.setSeconds(0, 0);
  startsAt.setMinutes(0);
  const laterSlot = new Date(startsAt.getTime() + 60 * 60 * 1000);
  const thirdSlot = new Date(startsAt.getTime() + 2 * 60 * 60 * 1000);
  const payload = {
    title: 'Personal astrology session',
    description: 'Private appointment',
    instructorName: 'Service Manager',
    price: 500,
    durationMinutes: 60,
    slots: [startsAt.toISOString(), laterSlot.toISOString()],
  };
  await request(app)
    .post('/api/admin/services')
    .set('Authorization', 'Bearer ' + first.accessToken)
    .send({ ...payload, slots: [...payload.slots, thirdSlot.toISOString()] })
    .expect(403);
  await User.updateOne(
    { _id: first.user.id },
    { $set: { 'subscription.serviceLimit': 1 } },
  );
  const created = await request(app)
    .post('/api/admin/services')
    .set('Authorization', `Bearer ${first.accessToken}`)
    .send(payload)
    .expect(201);
  assert.equal(created.body.service.bookingType, 'time_slots');
  assert.equal(String(created.body.service.owner), first.user.id);
  assert.equal(created.body.service.seats.length, 2);
  await request(app)
    .post('/api/admin/services')
    .set('Authorization', 'Bearer ' + first.accessToken)
    .send({ ...payload, title: 'Second astrology session' })
    .expect(403);

  const publicServices = await request(app).get('/api/services').expect(200);
  assert.equal(publicServices.body.services.length, 1);
  assert.equal(publicServices.body.services[0].slots.length, 2);
  const managerServices = await request(app)
    .get('/api/services')
    .set('Authorization', `Bearer ${first.accessToken}`)
    .expect(200);
  assert.equal(managerServices.body.services.length, 0);
  const selfBooking = await request(app)
    .post(`/api/services/${created.body.service._id}/slots/T001/payment`)
    .set('Authorization', `Bearer ${first.accessToken}`)
    .send({})
    .expect(403);
  assert.equal(selfBooking.body.code, 'CANNOT_BOOK_OWN_APPOINTMENT');
  const publicClasses = await request(app).get('/api/classes').expect(200);
  assert.equal(publicClasses.body.sessions.length, 0);

  const second = await registerUser('other-manager@example.com');
  await User.updateOne(
    { _id: second.user.id },
    { $set: { role: 'sub_admin', subscription: activeSubscription } },
  );
  const otherManagerServices = await request(app)
    .get('/api/services')
    .set('Authorization', `Bearer ${second.accessToken}`)
    .expect(200);
  assert.equal(otherManagerServices.body.services.length, 1);
  const isolated = await request(app)
    .get('/api/admin/services')
    .set('Authorization', `Bearer ${second.accessToken}`)
    .expect(200);
  assert.equal(isolated.body.services.length, 0);
  await request(app)
    .get('/api/admin/products')
    .set('Authorization', `Bearer ${second.accessToken}`)
    .expect(403);
  await request(app)
    .get('/api/admin/classes')
    .set('Authorization', `Bearer ${second.accessToken}`)
    .expect(403);
  await request(app)
    .put(`/api/admin/services/${created.body.service._id}`)
    .set('Authorization', `Bearer ${second.accessToken}`)
    .send(payload)
    .expect(404);

  const expired = await registerUser('expired-manager@example.com');
  await User.updateOne(
    { _id: expired.user.id },
    {
      $set: {
        role: 'sub_admin',
        subscription: {
          ...activeSubscription,
          currentPeriodEnd: new Date(Date.now() - 1000),
        },
      },
    },
  );
  await request(app)
    .get('/api/admin/services')
    .set('Authorization', 'Bearer ' + expired.accessToken)
    .expect(402);
});

test('admin overview includes legacy class sessions and their bookings', async () => {
  const admin = await registerUser('legacy-dashboard-admin@example.com');
  await User.updateOne({ _id: admin.user.id }, { $set: { role: 'admin' } });

  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await ClassSession.collection.insertOne({
    title: 'Legacy class session',
    instructorName: 'Session Instructor',
    price: 500,
    startsAt,
    durationMinutes: 60,
    seats: [
      { seatNumber: 'A1', status: 'booked' },
      {
        seatNumber: 'A2',
        status: 'pending_payment',
        holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await ClassSession.create({
    title: 'Sub-admin appointment',
    instructorName: 'Service Provider',
    bookingType: 'time_slots',
    price: 500,
    startsAt,
    durationMinutes: 60,
    seats: [{ seatNumber: 'T001', status: 'booked' }],
  });

  const response = await request(app)
    .get('/api/admin/dashboard')
    .set('Authorization', `Bearer ${admin.accessToken}`)
    .expect(200);
  assert.equal(response.body.metrics.classSessions, 1);
  assert.equal(response.body.metrics.classBookings, 2);
});

test('admins can inspect a sub-admin account appointments and bookings', async () => {
  const subAdmin = await registerUser('appointment-owner@example.com');
  const admin = await registerUser('appointment-viewer@example.com');
  const customer = await registerUser('appointment-customer@example.com');
  await User.updateOne(
    { _id: subAdmin.user.id },
    {
      $set: {
        role: 'sub_admin',
        subscription: {
          planKey: 'monthly',
          planName: 'Monthly',
          amount: 499,
          serviceLimit: 3,
          sessionLimit: 10,
          billingMode: 'manual',
          status: 'active',
          currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      },
    },
  );
  await User.updateOne({ _id: admin.user.id }, { $set: { role: 'admin' } });

  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const service = await ClassSession.create({
    title: 'Consultation appointment',
    description: 'Personal consultation',
    instructorName: 'Appointment Owner',
    bookingType: 'time_slots',
    owner: subAdmin.user.id,
    price: 600,
    startsAt,
    durationMinutes: 45,
    seats: [
      {
        seatNumber: 'T001',
        slotStartsAt: startsAt,
        status: 'booked',
        bookedBy: customer.user.id,
        bookedAt: new Date(),
      },
      {
        seatNumber: 'T002',
        slotStartsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
        status: 'available',
      },
    ],
  });

  const response = await request(app)
    .get(`/api/admin/sub-admins/${subAdmin.user.id}/appointments`)
    .set('Authorization', `Bearer ${admin.accessToken}`)
    .expect(200);
  assert.equal(response.body.services.length, 1);
  assert.equal(String(response.body.services[0]._id), String(service._id));
  assert.equal(response.body.services[0].title, 'Consultation appointment');
  assert.equal(response.body.services[0].appointments[0].status, 'booked');
  assert.equal(
    response.body.services[0].appointments[0].customer.email,
    'appointment-customer@example.com',
  );
  assert.equal(response.body.services[0].appointments[1].status, 'available');

  await request(app)
    .get(`/api/admin/sub-admins/${subAdmin.user.id}/appointments`)
    .set('Authorization', `Bearer ${subAdmin.accessToken}`)
    .expect(403);
  await request(app)
    .get('/api/admin/sub-admins/not-an-id/appointments')
    .set('Authorization', `Bearer ${admin.accessToken}`)
    .expect(400);
});

test('sub-admin appointment slots cannot extend beyond an active subscription', async () => {
  const manager = await registerUser('plan-bound-manager@example.com');
  const startsAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
  startsAt.setMinutes(0, 0, 0);
  const periodEnd = new Date(startsAt.getTime() + 60 * 60 * 1000);
  await User.updateOne(
    { _id: manager.user.id },
    {
      $set: {
        role: 'sub_admin',
        subscription: {
          planKey: 'starter',
          planName: 'Starter',
          amount: 499,
          serviceLimit: 3,
          sessionLimit: 2,
          billingMode: 'monthly',
          status: 'active',
          currentPeriodEnd: periodEnd,
        },
      },
    },
  );
  const payload = {
    title: 'Plan-bound appointment',
    description: '',
    instructorName: 'Plan Manager',
    price: 500,
    durationMinutes: 60,
    slots: [startsAt.toISOString()],
  };
  const created = await request(app)
    .post('/api/admin/services')
    .set('Authorization', `Bearer ${manager.accessToken}`)
    .send(payload)
    .expect(201);

  const afterPlanEnd = new Date(periodEnd.getTime() + 60 * 1000);
  const invalidPayload = {
    ...payload,
    slots: [afterPlanEnd.toISOString()],
  };
  const createBeyondEnd = await request(app)
    .post('/api/admin/services')
    .set('Authorization', `Bearer ${manager.accessToken}`)
    .send(invalidPayload)
    .expect(403);
  assert.equal(
    createBeyondEnd.body.code,
    'APPOINTMENT_AFTER_SUBSCRIPTION_END',
  );
  const updateBeyondEnd = await request(app)
    .put(`/api/admin/services/${created.body.service._id}`)
    .set('Authorization', `Bearer ${manager.accessToken}`)
    .send(invalidPayload)
    .expect(403);
  assert.equal(
    updateBeyondEnd.body.code,
    'APPOINTMENT_AFTER_SUBSCRIPTION_END',
  );

  await User.updateOne(
    { _id: manager.user.id },
    { $set: { 'subscription.status': 'past_due' } },
  );
  await request(app)
    .get('/api/admin/services')
    .set('Authorization', `Bearer ${manager.accessToken}`)
    .expect(402);
  const publicServices = await request(app).get('/api/services').expect(200);
  assert.equal(publicServices.body.services.length, 0);

  const customer = await registerUser('plan-expiry-customer@example.com');
  const bookingResponse = await request(app)
    .post(
      `/api/services/${created.body.service._id}/slots/T001/payment`,
    )
    .set('Authorization', `Bearer ${customer.accessToken}`)
    .send({})
    .expect(409);
  assert.equal(bookingResponse.body.code, 'APPOINTMENT_PLAN_EXPIRED');
});

test('sub-admin invitations require a verified subscription payment before creating an account', async () => {
  const token = crypto.randomBytes(32).toString('base64url');
  const { hashToken } = await import('../src/utils/tokens.js');
  const invitation = await SubAdminInvitation.create({
    email: 'invited-manager@example.com',
    name: 'Invited Manager',
    invitedBy: new mongoose.Types.ObjectId(),
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);
  const plans = await agent
    .get('/api/auth/sub-admin-subscription/plans')
    .expect(200);
  assert.equal(plans.body.plans[0].key, 'monthly');
  assert.equal(plans.body.plans[0].amount, 499);
  assert.equal(plans.body.plans.length, 3);

  const envKeys = ['CASHFREE_CLIENT_ID', 'CASHFREE_CLIENT_SECRET'];
  const originalEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/orders')) {
      assert.equal(JSON.parse(options.body).order_amount, 499);
      return new Response(JSON.stringify({
        order_id: JSON.parse(options.body).order_id,
        payment_session_id: 'test-payment-session',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/payments')) {
      return new Response(JSON.stringify([{
        payment_status: 'SUCCESS',
        payment_amount: 499,
        cf_payment_id: 'test-cf-payment',
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected Cashfree request: ${url}`);
  };

  try {
    const checkout = await agent
      .post('/api/auth/sub-admin-invitation/checkout')
    .set('Origin', 'http://localhost:5173')
    .set('X-CSRF-Token', csrfToken)
      .send({
        token,
        name: 'Invited Manager',
        phone: '9876543210',
        password: 'StrongPass123!',
        planKey: 'monthly',
        billingMode: 'manual',
        amount: 1,
      })
      .expect(201);
    assert.equal(checkout.body.amount, 499);
    const resumedCheckout = await agent
      .post('/api/auth/sub-admin-invitation/checkout')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        token,
        name: 'Invited Manager',
        phone: '9876543210',
        password: 'StrongPass123!',
        planKey: 'monthly',
        billingMode: 'manual',
      })
      .expect(201);
    assert.equal(resumedCheckout.body.reused, true);
    assert.equal(resumedCheckout.body.attemptId, checkout.body.attemptId);
    assert.equal(
      resumedCheckout.body.payment.paymentSessionId,
      checkout.body.payment.paymentSessionId,
    );
    const resumableAttempt = await agent
      .get('/api/auth/sub-admin-invitation/attempt')
      .query({ token })
      .expect(200);
    assert.equal(resumableAttempt.body.attempt._id, checkout.body.attemptId);
    assert.equal(
      resumableAttempt.body.attempt.paymentSessionId,
      checkout.body.payment.paymentSessionId,
    );
    assert.equal(await User.countDocuments({ email: invitation.email }), 0);

    const attempt = await SubAdminSubscriptionPayment.findById(
      checkout.body.attemptId,
    ).select('+passwordHash');
    assert.notEqual(attempt.passwordHash, 'StrongPass123!');

    const accepted = await agent
      .post('/api/auth/sub-admin-invitation/verify')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({ attemptId: checkout.body.attemptId, token })
      .expect(200);
    assert.equal(accepted.body.status, 'paid');
    assert.equal(accepted.body.user.role, 'sub_admin');
    assert.equal(accepted.body.user.email, invitation.email);
    const activeSubAdmin = await User.findById(accepted.body.user.id);
    assert.equal(activeSubAdmin.subscription.planKey, 'monthly');
    assert.equal(activeSubAdmin.subscription.status, 'active');
    assert.equal(activeSubAdmin.subscription.durationMonths, 1);
    assert.equal(activeSubAdmin.subscription.sessionLimit, 100);
    assert.ok(
      (await SubAdminInvitation.findById(invitation._id)).consumedAt,
    );
    assert.equal(
      await SubAdminSubscriptionPricing.countDocuments({
        key: { $in: ['monthly', 'quarterly', 'yearly'] },
      }),
      3,
    );

    await agent
      .post('/api/auth/sub-admin-invitation')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({ token, name: 'Invited Manager', password: 'StrongPass123!' })
      .expect(404);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('admins can configure monthly, quarterly, and yearly sub-admin plan limits', async () => {
  const administrator = await registerUser('plan-config-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const plans = await request(app)
    .get('/api/admin/sub-admin-subscription-plans')
    .set('Authorization', 'Bearer ' + administrator.accessToken)
    .expect(200);
  assert.deepEqual(
    plans.body.plans.map((plan) => plan.key),
    ['monthly', 'quarterly', 'yearly'],
  );
  const editedPlans = plans.body.plans.map((plan) =>
    plan.key === 'quarterly'
      ? { ...plan, amount: 2400, serviceLimit: 12, sessionLimit: 320 }
      : {
          ...plan,
          amount: Number(plan.amount),
          serviceLimit: Number(plan.serviceLimit),
          sessionLimit: Number(plan.sessionLimit),
        },
  );
  await request(app)
    .put('/api/admin/sub-admin-subscription-plans')
    .set('Authorization', 'Bearer ' + administrator.accessToken)
    .send({ plans: editedPlans })
    .expect(200);

  const publicPlans = await request(app)
    .get('/api/auth/sub-admin-subscription/plans')
    .expect(200);
  const quarterly = publicPlans.body.plans.find(
    (plan) => plan.key === 'quarterly',
  );
  assert.equal(quarterly.amount, 2400);
  assert.equal(quarterly.serviceLimit, 12);
  assert.equal(quarterly.sessionLimit, 320);
  assert.equal(quarterly.durationMonths, 3);
  assert.equal(
    publicPlans.body.plans.find((plan) => plan.key === 'yearly').intervalType,
    'YEAR',
  );
  const { accountPeriodEnd } = await import(
    '../src/services/subAdminSubscriptionService.js'
  );
  const periodStart = new Date('2025-01-31T12:00:00.000Z');
  assert.equal(
    accountPeriodEnd(periodStart, 3).toISOString(),
    '2025-04-30T12:00:00.000Z',
  );
  assert.equal(
    accountPeriodEnd(periodStart, 12).toISOString(),
    '2026-01-31T12:00:00.000Z',
  );
});

test('automatic sub-admin plans activate only after Cashfree mandate verification', async () => {
  const token = crypto.randomBytes(32).toString('base64url');
  const { hashToken } = await import('../src/utils/tokens.js');
  const invitation = await SubAdminInvitation.create({
    email: 'autopay-manager@example.com',
    name: 'Auto Manager',
    invitedBy: new mongoose.Types.ObjectId(),
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);
  const envKeys = ['CASHFREE_CLIENT_ID', 'CASHFREE_CLIENT_SECRET'];
  const originalEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/subscriptions')) {
      const body = JSON.parse(options.body);
      assert.equal(options.headers['x-api-version'], '2025-01-01');
      assert.equal(body.plan_details.plan_amount, 1299);
      assert.equal(body.plan_details.plan_intervals, 3);
      assert.equal(body.plan_details.plan_interval_type, 'MONTH');
      return new Response(JSON.stringify({
        subscription_id: body.subscription_id,
        subscription_session_id: 'test-subscription-session',
        subscription_status: 'INITIALIZED',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/subscriptions/pay')) {
      const body = JSON.parse(options.body);
      assert.equal(body.subscription_session_id, 'test-subscription-session');
      assert.equal(body.payment_type, 'AUTH');
      return new Response(JSON.stringify({
        data: { url: 'https://cashfree.example/authorize' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).includes('/subscriptions/DVSA_')) {
      return new Response(JSON.stringify({
        subscription_status: 'ACTIVE',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected Cashfree request: ${url}`);
  };

  try {
    const checkout = await agent
      .post('/api/auth/sub-admin-invitation/checkout')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        token,
        name: 'Auto Manager',
        phone: '9876543210',
        password: 'StrongPass123!',
        planKey: 'quarterly',
        billingMode: 'autopay',
      })
      .expect(201);
    assert.equal(checkout.body.paymentUrl, 'https://cashfree.example/authorize');
    assert.equal(await User.countDocuments({ email: invitation.email }), 0);

    const attempt = await SubAdminSubscriptionPayment.findById(
      checkout.body.attemptId,
    );
    const { processRecurringSubscriptionWebhook } = await import(
      '../src/services/subAdminSubscriptionService.js'
    );
    await processRecurringSubscriptionWebhook({
      data: {
        subscription: { subscription_id: attempt.providerSubscriptionId },
        payment: {
          payment_status: 'SUCCESS',
          payment_amount: 1299,
          cf_payment_id: 'test-recurring-payment',
        },
      },
    });

    const accepted = await agent
      .post('/api/auth/sub-admin-invitation/verify')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({ attemptId: checkout.body.attemptId, token })
      .expect(200);
    assert.equal(accepted.body.status, 'paid');
    const activeSubAdmin = await User.findById(accepted.body.user.id);
    assert.equal(activeSubAdmin.subscription.billingMode, 'autopay');
    assert.equal(activeSubAdmin.subscription.planKey, 'quarterly');
    assert.equal(activeSubAdmin.subscription.durationMonths, 3);
    assert.equal(activeSubAdmin.subscription.serviceLimit, 15);
    assert.equal(activeSubAdmin.subscription.sessionLimit, 500);
    assert.equal(activeSubAdmin.subscription.providerSubscriptionId.startsWith('DVSA_'), true);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('cancelling an automatic sub-admin signup cancels Cashfree and rejects late charges', async () => {
  const token = crypto.randomBytes(32).toString('base64url');
  const { hashToken } = await import('../src/utils/tokens.js');
  const invitation = await SubAdminInvitation.create({
    email: 'cancelled-autopay@example.com',
    name: 'Cancelled Manager',
    invitedBy: new mongoose.Types.ObjectId(),
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const agent = request.agent(app);
  const csrfToken = await getCsrf(agent);
  const envKeys = ['CASHFREE_CLIENT_ID', 'CASHFREE_CLIENT_SECRET'];
  const originalEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  const requests = [];
  process.env.CASHFREE_CLIENT_ID = 'test-client-id';
  process.env.CASHFREE_CLIENT_SECRET = 'test-client-secret';
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith('/subscriptions')) {
      const body = JSON.parse(options.body);
      return new Response(JSON.stringify({
        subscription_id: body.subscription_id,
        subscription_session_id: 'test-cancel-subscription-session',
        subscription_status: 'INITIALIZED',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/subscriptions/pay')) {
      return new Response(JSON.stringify({
        data: { url: 'https://cashfree.example/cancel-authorize' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (/\/subscriptions\/DVSA_[^/]+$/.test(String(url))) {
      return new Response(JSON.stringify({
        subscription_status: 'INITIALIZED',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (String(url).endsWith('/manage')) {
      assert.equal(JSON.parse(options.body).action, 'CANCEL');
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected Cashfree request: ${url}`);
  };

  try {
    const checkout = await agent
      .post('/api/auth/sub-admin-invitation/checkout')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({
        token,
        name: 'Cancelled Manager',
        phone: '9876543210',
        password: 'StrongPass123!',
        planKey: 'monthly',
        billingMode: 'autopay',
      })
      .expect(201);

    const cancelled = await agent
      .post('/api/auth/sub-admin-invitation/cancel')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfToken)
      .send({ token, attemptId: checkout.body.attemptId })
      .expect(200);
    assert.equal(cancelled.body.status, 'cancelled');
    assert.ok(requests.some(({ url }) => url.endsWith('/manage')));

    const { processRecurringSubscriptionWebhook } = await import(
      '../src/services/subAdminSubscriptionService.js'
    );
    const attempt = await SubAdminSubscriptionPayment.findById(
      checkout.body.attemptId,
    );
    await processRecurringSubscriptionWebhook({
      data: {
        subscription: { subscription_id: attempt.providerSubscriptionId },
        payment: {
          payment_status: 'SUCCESS',
          payment_amount: 499,
          cf_payment_id: 'late-cancelled-payment',
        },
      },
    });
    assert.equal(
      (await SubAdminSubscriptionPayment.findById(attempt._id)).status,
      'refund_required',
    );
    assert.equal(await User.countDocuments({ email: invitation.email }), 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('admins can email a time-limited sub-admin invitation link', async () => {
  const administrator = await registerUser('invitation-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const messages = [];
  const smtp = await startSmtpCapture(messages);
  const envKeys = [
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_SECURE',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'SMTP_FROM',
  ];
  const originalEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  );
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = 'false';
  process.env.SMTP_USER = '';
  process.env.SMTP_PASSWORD = '';
  process.env.SMTP_FROM = 'Divine Vikas <support@divinevikas.test>';

  try {
    await request(app)
      .post('/api/admin/sub-admin-invitations')
      .set('Authorization', 'Bearer ' + administrator.accessToken)
      .send({ name: 'New Manager', email: 'new-manager@example.com' })
      .expect(201);
    assert.match(messages[0], /Subject:.*invited/);
    const message = messages[0]
      .replace(/=\r\n/g, '')
      .replace(/=3D/g, '=');
    assert.match(message, /sub-admin-invitation\?token=/);
    const active = await SubAdminInvitation.findOne({
      email: 'new-manager@example.com',
      consumedAt: null,
    });
    assert.ok(active);
    const remainingMs = active.expiresAt.getTime() - Date.now();
    assert.ok(remainingMs > 23 * 60 * 60 * 1000);
    assert.ok(remainingMs <= 24 * 60 * 60 * 1000);
    assert.match(message, /one-time link expires in 24 hours/i);
  } finally {
    await new Promise((resolve) => smtp.server.close(resolve));
    for (const key of envKeys) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  }
});

test('admin accounts cannot use customer order, session, or appointment booking APIs', async () => {
  const administrator = await registerUser('admin-customer-actions@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const headers = {
    Authorization: `Bearer ${administrator.accessToken}`,
    Origin: 'http://localhost:5173',
    'X-CSRF-Token': administrator.csrfToken,
  };

  await request(app)
    .post('/api/orders')
    .set(headers)
    .send({})
    .expect(403);
  await request(app)
    .get('/api/orders/mine')
    .set('Authorization', headers.Authorization)
    .expect(403);
  await request(app)
    .post('/api/classes/not-a-class-id/seats/payment')
    .set(headers)
    .send({ seatNumbers: ['S01'] })
    .expect(403);
  await request(app)
    .post('/api/services/not-a-service-id/slots/S01/payment')
    .set(headers)
    .send({})
    .expect(403);
  await request(app)
    .get('/api/admin/orders')
    .set('Authorization', headers.Authorization)
    .expect(200);
});

test('Shiprocket blocked login is not retried for the same credentials', async () => {
  const { getShiprocketCouriers } = await import('../src/services/shiprocketService.js');
  const previousFetch = globalThis.fetch;
  const previousEnvironment = {
    SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
    SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
    SHIPROCKET_PICKUP_POSTCODE: process.env.SHIPROCKET_PICKUP_POSTCODE,
  };
  let loginRequests = 0;
  process.env.SHIPROCKET_EMAIL = 'blocked-account@example.test';
  process.env.SHIPROCKET_PASSWORD = 'blocked-account-password';
  process.env.SHIPROCKET_PICKUP_POSTCODE = '411001';
  globalThis.fetch = async () => {
    loginRequests += 1;
    return Response.json(
      {
        message: 'User blocked due to too many failed login attempts.',
      },
      { status: 401 },
    );
  };

  try {
    const requestCourierSearch = () => getShiprocketCouriers({
      deliveryPostalCode: '411002',
      weight: 1,
      declaredValue: 250,
    });
    const concurrentFailures = await Promise.allSettled([
      requestCourierSearch(),
      requestCourierSearch(),
    ]);
    assert.ok(concurrentFailures.every(
      (result) => result.status === 'rejected'
        && result.reason.code === 'SHIPROCKET_AUTH_BLOCKED',
    ));
    await assert.rejects(requestCourierSearch(), {
      code: 'SHIPROCKET_AUTH_BLOCKED',
    });
    assert.equal(loginRequests, 1);
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Shiprocket create-order responses normalize nested IDs and reject incomplete data', async () => {
  const { createShiprocketOrder } = await import(
    '../src/services/shiprocketService.js'
  );
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
    SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
    SHIPROCKET_PICKUP_LOCATION: process.env.SHIPROCKET_PICKUP_LOCATION,
  };
  let responseBody = {
    payload: { data: { order_id: 123, shipment_id: 456 } },
  };
  process.env.SHIPROCKET_EMAIL = 'shiprocket-response@example.test';
  process.env.SHIPROCKET_PASSWORD = 'test-shiprocket-password';
  process.env.SHIPROCKET_PICKUP_LOCATION = 'Test Pickup';
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/login'))
      return Response.json({ token: 'test-shiprocket-token' });
    if (String(url).endsWith('/orders/create/adhoc'))
      return Response.json(responseBody);
    throw new Error(`Unexpected Shiprocket request: ${url}`);
  };

  try {
    const order = {
      _id: 'test-order-id',
      total: 250,
      shippingAddress: {
        fullName: 'Test User',
        phone: '9876543210',
        line1: 'Test Road',
        city: 'Pune',
        state: 'Maharashtra',
        postalCode: '411001',
      },
      items: [{
        product: 'test-product-id',
        name: 'Test Product',
        quantity: 1,
        price: 250,
      }],
    };
    const normalized = await createShiprocketOrder(order, {
      weight: 1,
      length: 20,
      breadth: 15,
      height: 10,
    });
    assert.equal(normalized.order_id, 123);
    assert.equal(normalized.shipment_id, 456);

    responseBody = { message: 'Order created, but IDs were omitted' };
    await assert.rejects(
      createShiprocketOrder(order, {
        weight: 1,
        length: 20,
        breadth: 15,
        height: 10,
      }),
      {
        code: 'SHIPROCKET_INVALID_RESPONSE',
        message: /Order created, but IDs were omitted/,
      },
    );
    responseBody = {
      message: 'Wrong Pickup location entered. Please choose one location.',
    };
    await assert.rejects(
      createShiprocketOrder(order, {
        weight: 1,
        length: 20,
        breadth: 15,
        height: 10,
      }),
      {
        code: 'SHIPROCKET_INVALID_PICKUP_LOCATION',
        message: /exact pickup location name/,
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Shiprocket AWB assignment normalizes success and preserves provider failures', async () => {
  const { assignShiprocketCourier } = await import(
    '../src/services/shiprocketService.js'
  );
  const previousFetch = globalThis.fetch;
  const previousEnvironment = {
    SHIPROCKET_EMAIL: process.env.SHIPROCKET_EMAIL,
    SHIPROCKET_PASSWORD: process.env.SHIPROCKET_PASSWORD,
  };
  let responseBody = {
    awb_assign_status: 1,
    response: {
      data: { awb_code: 'TEST-AWB-456', courier_name: 'Test Courier' },
    },
  };
  process.env.SHIPROCKET_EMAIL = 'shiprocket-awb@example.test';
  process.env.SHIPROCKET_PASSWORD = 'test-shiprocket-password';
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/auth/login'))
      return Response.json({ token: 'test-shiprocket-token' });
    if (String(url).endsWith('/courier/assign/awb'))
      return Response.json(responseBody);
    throw new Error(`Unexpected Shiprocket request: ${url}`);
  };

  try {
    const assigned = await assignShiprocketCourier(456, 58);
    assert.equal(assigned.awb_code, 'TEST-AWB-456');
    assert.equal(assigned.courier_name, 'Test Courier');

    responseBody = {
      response: { message: 'Courier service is not available for this shipment' },
    };
    await assert.rejects(
      assignShiprocketCourier(456, 58),
      {
        code: 'SHIPROCKET_AWB_FAILED',
        message: /Courier service is not available/,
      },
    );

    responseBody = { success: true, message: 'We are processing your request' };
    await assert.rejects(
      assignShiprocketCourier(456, 58),
      {
        code: 'SHIPROCKET_AWB_PENDING',
        message: /shipment order already exists/,
      },
    );
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('paid customer checkout automatically books shipment visible to admin', async () => {
  const customer = await registerUser('automated-checkout-customer@example.com');
  const administrator = await registerUser('automated-checkout-admin@example.com');
  await User.updateOne(
    { _id: administrator.user.id },
    { $set: { role: 'admin' } },
  );
  const product = await Product.create({
    name: 'Automated Checkout Product',
    price: 250,
    stock: 2,
    shippingWeightKg: 0.35,
    shippingLengthCm: 25,
    shippingBreadthCm: 20,
    shippingHeightCm: 10,
  });
  const address = {
    fullName: 'Test Customer',
    phone: '9876543210',
    line1: 'Test Road',
    city: 'Pune',
    state: 'Maharashtra',
    postalCode: '411001',
  };
  const env = {
    SHIPROCKET_AUTO_BOOK_PAID_ORDERS: 'true',
    SHIPROCKET_AUTO_BOOK_MAX_ITEMS: '5',
    SHIPROCKET_COURIER_SELECTION: 'lowest_cost',
    SHIPROCKET_EMAIL: 'shiprocket@example.test',
    SHIPROCKET_PASSWORD: 'test-shiprocket-password',
    SHIPROCKET_PICKUP_LOCATION: 'Test Pickup',
    SHIPROCKET_PICKUP_POSTCODE: '411001',
    CASHFREE_CLIENT_ID: 'test-client-id',
    CASHFREE_CLIENT_SECRET: 'test-cashfree-secret',
  };
  const originalEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  const shiprocketRequests = [];
  globalThis.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.includes('/pg/orders/')) {
      return Response.json([{
        payment_status: 'SUCCESS',
        payment_amount: 300,
        cf_payment_id: 'test-paid-checkout',
      }]);
    }
    if (requestUrl.endsWith('/pg/orders')) {
      return Response.json({
        order_id: JSON.parse(options.body).order_id,
        payment_session_id: 'test-payment-session',
      });
    }
    shiprocketRequests.push(requestUrl);
    if (requestUrl.endsWith('/auth/login'))
      return Response.json({ token: 'test-shiprocket-token' });
    if (requestUrl.includes('/courier/serviceability/'))
      return Response.json({
        data: {
          available_courier_companies: [{
            courier_company_id: 22,
            courier_name: 'Test Courier',
            rate: 50,
            estimated_delivery_days: 4,
          }],
        },
      });
    if (requestUrl.endsWith('/orders/create/adhoc'))
      return Response.json({
        data: { order_id: 123, shipment_id: 456 },
      });
    if (requestUrl.endsWith('/courier/assign/awb'))
      return Response.json({
        response: {
          data: { awb_code: 'TEST-AWB-456', courier_name: 'Test Courier' },
        },
      });
    if (requestUrl.endsWith('/courier/generate/label'))
      return Response.json({ label_url: 'https://labels.example.test/test.pdf' });
    throw new Error(`Unexpected Shiprocket request: ${requestUrl}`);
  };

  try {
    Object.assign(process.env, env);
    const checkout = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .send({
        items: [{ product: String(product._id), quantity: 1 }],
        shippingAddress: address,
        paymentMethod: 'cashfree',
        shippingCourierId: 22,
        shippingRate: 50,
      })
      .expect(201);
    const payment = await request(app)
      .post(`/api/orders/${checkout.body.attemptId}/verify-payment`)
      .set({ Authorization: `Bearer ${customer.accessToken}` })
      .expect(200);
    assert.equal(payment.body.paymentStatus, 'paid');
    assert.equal(payment.body.order.status, 'paid');
    assert.equal(payment.body.order.total, 300);
    assert.equal(payment.body.order.shippingCost, 50);

    let bookedOrder;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      bookedOrder = await Order.findById(payment.body.order._id);
      if (['booked', 'failed'].includes(bookedOrder.shipping.autoBookingStatus))
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(bookedOrder.shipping.autoBookingStatus, 'booked');
    assert.equal(bookedOrder.shipping.shipmentStatus, 'ready_to_ship');
    assert.equal(bookedOrder.status, 'processing');
    assert.equal(bookedOrder.tracking.trackingNumber, 'TEST-AWB-456');
    assert.equal(bookedOrder.shipping.labelUrl, 'https://labels.example.test/test.pdf');
    assert.ok(shiprocketRequests.some((url) => url.endsWith('/orders/create/adhoc')));

    const adminOrders = await request(app)
      .get('/api/admin/orders')
      .set({ Authorization: `Bearer ${administrator.accessToken}` })
      .expect(200);
    const adminOrder = adminOrders.body.orders.find(
      (order) => order._id === String(bookedOrder._id),
    );
    assert.ok(adminOrder);
    assert.equal(adminOrder.status, 'processing');
    assert.equal(adminOrder.total, 300);
    assert.equal(adminOrder.shippingCost, 50);
    assert.equal(adminOrder.shipping.autoBookingStatus, 'booked');
    assert.equal(adminOrder.tracking.trackingNumber, 'TEST-AWB-456');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('automatic Shiprocket booking selects the configured courier and saves shipment details', async () => {
  const customer = await registerUser('automatic-shipment@example.com');
  const product = await Product.create({
    name: 'Automatic Shipment Product',
    price: 250,
    stock: 1,
    shippingLengthCm: 25,
    shippingBreadthCm: 20,
    shippingHeightCm: 10,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 250,
      quantity: 2,
      shippingWeightKg: 0.4,
      shippingLengthCm: 25,
      shippingBreadthCm: 20,
      shippingHeightCm: 10,
    }],
    total: 500,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
  });

  const env = {
    SHIPROCKET_AUTO_BOOK_PAID_ORDERS: 'true',
    SHIPROCKET_AUTO_BOOK_MAX_ITEMS: '5',
    SHIPROCKET_COURIER_SELECTION: 'lowest_cost',
    SHIPROCKET_EMAIL: 'shiprocket@example.test',
    SHIPROCKET_PASSWORD: 'test-password',
    SHIPROCKET_PICKUP_LOCATION: 'Test Pickup',
    SHIPROCKET_PICKUP_POSTCODE: '411001',
  };
  const originalEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  let createdShipment;
  let assignedCourier;
  globalThis.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.endsWith('/auth/login'))
      return Response.json({ token: 'test-shiprocket-token' });
    if (requestUrl.includes('/courier/serviceability/'))
      return Response.json({
        data: {
          available_courier_companies: [
            {
              courier_company_id: 11,
              courier_name: 'Fast Courier',
              rate: 100,
              estimated_delivery_days: 1,
            },
            {
              courier_company_id: 22,
              courier_name: 'Low Cost Courier',
              rate: 50,
              estimated_delivery_days: 4,
            },
          ],
        },
      });
    if (requestUrl.endsWith('/orders/create/adhoc')) {
      createdShipment = JSON.parse(options.body);
      return Response.json({ order_id: 123, shipment_id: 456 });
    }
    if (requestUrl.endsWith('/courier/assign/awb')) {
      assignedCourier = JSON.parse(options.body).courier_id;
      return Response.json({
        response: { data: { awb_code: 'TEST-AWB-456', courier_name: 'Low Cost Courier' } },
      });
    }
    if (requestUrl.endsWith('/courier/generate/label'))
      return Response.json({ label_url: 'https://labels.example.test/test.pdf' });
    throw new Error(`Unexpected Shiprocket request: ${requestUrl}`);
  };

  try {
    Object.assign(process.env, env);
    const { automatePaidOrderShipping } = await import(
      '../src/services/automaticOrderShippingService.js'
    );
    assert.equal(await automatePaidOrderShipping(order._id), true);

    const bookedOrder = await Order.findById(order._id);
    assert.equal(bookedOrder.shipping.autoBookingStatus, 'booked');
    assert.equal(bookedOrder.shipping.package.weight, 0.8);
    assert.equal(bookedOrder.shipping.package.length, 25);
    assert.equal(bookedOrder.shipping.package.breadth, 20);
    assert.equal(bookedOrder.shipping.package.height, 20);
    assert.equal(bookedOrder.shipping.selectedCourierId, 22);
    assert.equal(assignedCourier, 22);
    assert.equal(createdShipment.weight, 0.8);
    assert.equal(createdShipment.length, 25);
    assert.equal(createdShipment.breadth, 20);
    assert.equal(createdShipment.height, 20);
    assert.equal(bookedOrder.tracking.trackingNumber, 'TEST-AWB-456');
    assert.equal(bookedOrder.shipping.labelUrl, 'https://labels.example.test/test.pdf');
    assert.equal(bookedOrder.status, 'processing');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('automatic Shiprocket booking falls back to manual fulfillment without product weight', async () => {
  const customer = await registerUser('missing-shipping-weight@example.com');
  const product = await Product.create({
    name: 'Product Without Shipping Weight',
    price: 100,
    stock: 1,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 100,
      quantity: 1,
    }],
    total: 100,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
  });
  const originalEnv = {
    enabled: process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS,
  };

  try {
    process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS = 'true';
    const { automatePaidOrderShipping } = await import(
      '../src/services/automaticOrderShippingService.js'
    );
    assert.equal(await automatePaidOrderShipping(order._id), false);
    const failedOrder = await Order.findById(order._id);
    assert.equal(failedOrder.shipping.autoBookingStatus, 'failed');
    assert.match(failedOrder.shipping.autoBookingError, /Add shipping weight/);
    assert.equal(failedOrder.shipping.shiprocketOrderId, '');
  } finally {
    process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS = originalEnv.enabled;
  }
});

test('automatic Shiprocket booking requires product dimensions', async () => {
  const customer = await registerUser('missing-shipping-dimensions@example.com');
  const product = await Product.create({
    name: 'Product Without Shipping Dimensions',
    price: 100,
    stock: 1,
    shippingWeightKg: 0.2,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 100,
      quantity: 1,
      shippingWeightKg: 0.2,
    }],
    total: 100,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
  });
  const originalEnabled = process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS;
  const originalFetch = globalThis.fetch;
  let shiprocketRequested = false;
  globalThis.fetch = async () => {
    shiprocketRequested = true;
    throw new Error('Orders without product dimensions must not be booked');
  };

  try {
    process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS = 'true';
    const { automatePaidOrderShipping } = await import(
      '../src/services/automaticOrderShippingService.js'
    );
    assert.equal(await automatePaidOrderShipping(order._id), false);

    const updatedOrder = await Order.findById(order._id);
    assert.equal(updatedOrder.shipping.autoBookingStatus, 'manual_required');
    assert.match(updatedOrder.shipping.autoBookingError, /dimensions are missing/);
    assert.equal(updatedOrder.shipping.shiprocketOrderId, '');
    assert.equal(shiprocketRequested, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEnabled === undefined)
      delete process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS;
    else process.env.SHIPROCKET_AUTO_BOOK_PAID_ORDERS = originalEnabled;
  }
});

test('large orders require manual Shiprocket fulfillment', async () => {
  const customer = await registerUser('large-order-manual-shipping@example.com');
  const product = await Product.create({
    name: 'Large Order Product',
    price: 100,
    stock: 20,
    shippingWeightKg: 0.1,
    shippingLengthCm: 20,
    shippingBreadthCm: 15,
    shippingHeightCm: 20,
  });
  const order = await Order.create({
    user: customer.user.id,
    items: [{
      product: product._id,
      name: product.name,
      price: 100,
      quantity: 20,
      shippingWeightKg: 0.1,
      shippingLengthCm: 20,
      shippingBreadthCm: 15,
      shippingHeightCm: 20,
    }],
    total: 2000,
    shippingAddress: {
      fullName: 'Test User',
      phone: '9876543210',
      line1: 'Test Road',
      city: 'Pune',
      state: 'Maharashtra',
      postalCode: '411001',
    },
    paymentMethod: 'cashfree',
    paymentStatus: 'paid',
    status: 'paid',
  });
  const env = {
    SHIPROCKET_AUTO_BOOK_PAID_ORDERS: 'true',
    SHIPROCKET_AUTO_BOOK_MAX_ITEMS: '5',
  };
  const originalEnv = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  const originalFetch = globalThis.fetch;
  let shiprocketRequested = false;
  globalThis.fetch = async () => {
    shiprocketRequested = true;
    throw new Error('Large orders must not be booked automatically');
  };

  try {
    Object.assign(process.env, env);
    const { automatePaidOrderShipping } = await import(
      '../src/services/automaticOrderShippingService.js'
    );
    assert.equal(await automatePaidOrderShipping(order._id), false);

    const updatedOrder = await Order.findById(order._id);
    assert.equal(updatedOrder.shipping.autoBookingStatus, 'manual_required');
    assert.match(updatedOrder.shipping.autoBookingError, /20 items/);
    assert.match(updatedOrder.shipping.autoBookingError, /limit of 5/);
    assert.equal(updatedOrder.shipping.shiprocketOrderId, '');
    assert.equal(shiprocketRequested, false);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Shiprocket courier selection supports lowest-cost, fastest, and recommended strategies', async () => {
  const { selectShiprocketCourier } = await import('../src/config/shipping.js');
  const couriers = [
    {
      courier_company_id: 1,
      rate: 100,
      estimated_delivery_days: 1,
    },
    {
      courier_company_id: 2,
      rate: 50,
      estimated_delivery_days: 4,
      is_recommended: true,
    },
  ];

  assert.equal(selectShiprocketCourier(couriers, 'lowest_cost'), couriers[1]);
  assert.equal(selectShiprocketCourier(couriers, 'fastest'), couriers[0]);
  assert.equal(selectShiprocketCourier(couriers, 'recommended'), couriers[1]);
  assert.equal(selectShiprocketCourier([], 'lowest_cost'), null);
});
