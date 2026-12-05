import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSessionAssistRoutes } from './routes.js';

afterEach(() => vi.restoreAllMocks());

const makeRoute = () => {
  const app = express();
  app.use(express.json());
  const recordOutcome = vi.fn(async () => undefined);
  registerSessionAssistRoutes(app, { recordOutcome });
  return { app, recordOutcome };
};

describe('session assist routes', () => {
  it('validates outcome payloads with 400 on invalid inputs', async () => {
    const { app, recordOutcome } = makeRoute();

    await request(app).post('/api/session-assist/outcome').send({}).expect(400);
    await request(app).post('/api/session-assist/outcome').send({
      sessionId: ' ',
      forMessageID: 'msg_1',
      suggestion: 'Run tests',
      outcome: 'accepted',
    }).expect(400);
    await request(app).post('/api/session-assist/outcome').send({
      sessionId: 'ses_1',
      forMessageID: 'msg_1',
      suggestion: 'Run tests',
      outcome: 'unknown_outcome',
    }).expect(400);
    await request(app).post('/api/session-assist/outcome').send({
      sessionId: 'ses_1',
      forMessageID: 'msg_1',
      suggestion: '   ',
      outcome: 'dismissed',
    }).expect(400);

    expect(recordOutcome).not.toHaveBeenCalled();
  });

  it('forwards valid outcomes to recordOutcome and returns 200', async () => {
    const { app, recordOutcome } = makeRoute();

    const response = await request(app)
      .post('/api/session-assist/outcome')
      .send({
        sessionId: ' ses_1 ',
        forMessageID: ' msg_1 ',
        suggestion: ' Run tests ',
        outcome: 'accepted_edited',
        sentText: 'Run tests in packages/web',
      })
      .expect(200);

    expect(response.body).toEqual({ ok: true });
    expect(recordOutcome).toHaveBeenCalledWith({
      sessionId: 'ses_1',
      forMessageID: 'msg_1',
      suggestion: 'Run tests',
      outcome: 'accepted_edited',
      sentText: 'Run tests in packages/web',
    });
  });

  it('remains best-effort and still returns 200 if recordOutcome rejects', async () => {
    const { app, recordOutcome } = makeRoute();
    recordOutcome.mockRejectedValue(new Error('disk full'));

    const response = await request(app)
      .post('/api/session-assist/outcome')
      .send({
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        suggestion: 'Run tests',
        outcome: 'dismissed',
      })
      .expect(200);

    expect(response.body).toEqual({ ok: true });
  });
});
