import React from 'react';
import Modal from './ui/Modal';
import Button from './ui/Button';

export default function LegalModal({ isOpen, onClose, type, onAccept }) {
  const isTerms = type === 'terms';

  const title = isTerms ? 'Terms of Service' : 'Privacy Policy';
  const description = isTerms
    ? 'Effective immediately for all registered merchants · September 2026'
    : 'Committed to robust data protection for African merchants · September 2026';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      description={description}
      size="xl"
      footer={
        <div className="w-full flex items-center justify-between gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
          >
            Go Back
          </Button>

          {onAccept && (
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                onAccept(type);
                onClose();
              }}
            >
              I Agree &amp; Continue
            </Button>
          )}
        </div>
      }
    >
      <div className="space-y-6 text-body text-text-secondary pr-1">
        {isTerms ? (
          <>
            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">1. Agreement to Terms</h4>
              <p>
                These Terms of Service constitute a legally binding agreement between you (whether personally or on behalf of an entity, &quot;Merchant&quot;, &quot;you&quot;) and Zana POS (&quot;we&quot;, &quot;us&quot;, or &quot;our&quot;), concerning your access to and use of the Zana POS web application, cloud APIs, and related point-of-sale services.
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">2. Subscriptions &amp; Billing Cycles</h4>
              <p>
                Zana POS services are made available on a subscription basis (Starter, Growth, Pro tiers). Subscriptions are billed in advance on a recurring monthly or annual basis via supported payment rails (including Safaricom M-Pesa STK push, credit/debit cards, and direct bank transfers).
              </p>
              <ul className="list-disc pl-5 space-y-1.5 mt-2 text-small">
                <li><strong>Free Trial:</strong> New organizations receive a 14-day evaluation trial without payment requirement.</li>
                <li><strong>Plan Quotas:</strong> Each subscription tier enforces maximum physical branch counts and staff user seat quotas. Exceeding tier quotas requires an immediate upgrade or branch decommission.</li>
                <li><strong>Automatic Renewal:</strong> Unless canceled prior to the end of the current billing cycle, your subscription will automatically renew.</li>
              </ul>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">3. Merchant Data &amp; Confidentiality</h4>
              <p>
                You retain complete and exclusive ownership of all inventory records, transaction receipts, customer ledgers, and financial reports processed through your Zana POS organization tenant. Zana POS will never sell, lease, or monetize your proprietary sales figures or customer identities.
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">4. Service Availability &amp; Offline Continuity</h4>
              <p>
                We target a 99.9% cloud service uptime availability. The Zana POS cashier terminal includes local caching designed to facilitate transaction recording during transient network connectivity interruptions. Transactions cached offline are automatically committed to the central cloud database once network access is restored.
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">5. Termination &amp; Cancellation</h4>
              <p>
                You may cancel your subscription at any time through the Billing &amp; Subscription management portal. Cancellation becomes effective at the conclusion of your current paid billing period, during which you will retain full operational access to your account and historical data exports.
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">6. Contact Information</h4>
              <p>
                For inquiries regarding these Terms of Service, reach out to our legal and merchant compliance team at{' '}
                <a href="mailto:support@zanapos.com" className="text-primary font-medium underline">
                  support@zanapos.com
                </a>.
              </p>
            </section>
          </>
        ) : (
          <>
            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">1. Information We Collect</h4>
              <p>
                To provide, secure, and maintain point of sale and inventory management services, Zana POS collects:
              </p>
              <ul className="list-disc pl-5 space-y-1.5 mt-2 text-small">
                <li><strong>Account Registration Details:</strong> Business name, administrator full name, email address, phone number, and physical store branch addresses.</li>
                <li><strong>Operational Records:</strong> Stock catalog items, barcode serials, purchase orders, sales transactions, receipts, customer contact info for loyalty tracking, and expense entries.</li>
                <li><strong>Payment Reconciliation Data:</strong> M-Pesa transaction reference IDs, phone numbers used for STK Push prompt requests, and payment settlement statuses. We do NOT store debit/credit card CVVs or bank credentials.</li>
              </ul>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">2. How We Protect Your Data</h4>
              <p>
                Your business records are protected by industry-standard security architectures:
              </p>
              <ul className="list-disc pl-5 space-y-1.5 mt-2 text-small">
                <li><strong>Tenant Isolation:</strong> Multi-tenant database partitioning ensures no organization can access another merchant&apos;s operational or customer data.</li>
                <li><strong>Cryptographic Security:</strong> All API authentication utilizes asymmetric RS256 JWT tokens with automatic key rotation and strict token revocation.</li>
                <li><strong>Transport Layer Security:</strong> All traffic between POS clients and cloud servers is encrypted using modern TLS 1.3 encryption.</li>
                <li><strong>Automated Backups:</strong> Point-in-time database backups safeguard against hardware failure or accidental data loss.</li>
              </ul>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">3. Sharing of Information</h4>
              <p>
                Zana POS does not sell, rent, or trade merchant personal or transaction data to third-party advertisers. Information is only transferred to verified infrastructural sub-processors necessary to provide our core services (such as cloud hosting facilities and telecom SMS/M-Pesa payment gateways).
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">4. Merchant Data Rights</h4>
              <p>
                You have the right to request a full structured export of all inventory, sales, customer, and accounting records at any time via CSV or Excel format. Upon account termination, you may request permanent deletion of all tenant data.
              </p>
            </section>

            <section>
              <h4 className="text-h4 font-bold text-text-primary mb-2">5. Privacy Contact</h4>
              <p>
                For data protection inquiries or to exercise your privacy rights under local data protection regulations, contact our Data Protection Officer at{' '}
                <a href="mailto:privacy@zanapos.com" className="text-primary font-medium underline">
                  privacy@zanapos.com
                </a>.
              </p>
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}
