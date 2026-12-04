'use strict';

// Jest-only Nodemailer replacement. The Jest moduleNameMapper points here,
// so even a configured developer .env can never open a real SMTP connection.
if (process.env.NODE_ENV !== 'test') {
  throw new Error('The test Nodemailer transport may only be loaded in NODE_ENV=test.');
}

function createTransport() {
  return {
    verify(callback) {
      if (typeof callback === 'function') callback(null, true);
      return Promise.resolve(true);
    },
    async sendMail(message) {
      return {
        accepted: message && message.to ? [message.to] : [],
        rejected: [],
        messageId: 'jest-smtp-mock'
      };
    }
  };
}

module.exports = { createTransport };
