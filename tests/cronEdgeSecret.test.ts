/**
 * The cron router's shared-secret gate (requireEdgeSecret). It is compared in constant time, so this
 * pins the behaviour that must not change: only the exact `Bearer <secret>` header gets through.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/services/notifications.service', () => ({
  ...jest.requireActual('../src/services/notifications.service'),
  dispatchPendingPushes: jest.fn().mockResolvedValue({ sent: 0 }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cronRoutes = require('../src/routes/cron.routes').default;

const app = express();
app.use(express.json());
app.use('/cron', cronRoutes);

const SECRET = 'test-edge-secret-0123456789';

describe('cron requireEdgeSecret', () => {
  const prev = process.env.KINEMATIC_EDGE_SECRET;
  afterAll(() => { process.env.KINEMATIC_EDGE_SECRET = prev; });

  it('refuses with 503 when the secret is not configured', async () => {
    delete process.env.KINEMATIC_EDGE_SECRET;
    const r = await request(app).post('/cron/dispatch-pushes').set('Authorization', `Bearer ${SECRET}`);
    expect(r.status).toBe(503);
  });

  it.each([
    ['no header', undefined],
    ['wrong secret', 'Bearer nope'],
    ['secret with a suffix', `Bearer ${SECRET}x`],
    ['secret without Bearer', SECRET],
    ['prefix of the secret', `Bearer ${SECRET.slice(0, 5)}`],
  ])('rejects %s with 401', async (_label, header) => {
    process.env.KINEMATIC_EDGE_SECRET = SECRET;
    let req = request(app).post('/cron/dispatch-pushes');
    if (header !== undefined) req = req.set('Authorization', header);
    const r = await req;
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('BAD_EDGE_SECRET');
  });

  it('accepts the exact Bearer secret', async () => {
    process.env.KINEMATIC_EDGE_SECRET = SECRET;
    const r = await request(app).post('/cron/dispatch-pushes').set('Authorization', `Bearer ${SECRET}`).send({});
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
  });
});
