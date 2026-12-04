'use strict';

const nodemailer = require('nodemailer');

describe('Jest SMTP isolation', () => {
  test('uses a local no-network transport even when SMTP configuration exists', async () => {
    const originalHost = process.env.SMTP_HOST;
    const originalPort = process.env.SMTP_PORT;

    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_PORT = '587';

    try {
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT)
      });

      await expect(transport.verify()).resolves.toBe(true);
      await expect(transport.sendMail({ to: 'test@example.invalid' })).resolves.toMatchObject({
        messageId: 'jest-smtp-mock'
      });
    } finally {
      if (originalHost === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = originalHost;
      if (originalPort === undefined) delete process.env.SMTP_PORT;
      else process.env.SMTP_PORT = originalPort;
    }
  });
});
