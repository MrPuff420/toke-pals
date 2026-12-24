import { useEffect, useRef, useState } from 'react';

/**
 * Subtle footer links that open the Terms of Service and Privacy Policy.
 * Plain-English summaries for the Toke Pals game and collection.
 */

const LAST_UPDATED = '24 December 2026';

const DOCS = {
  terms: {
    label: 'Terms of Service',
    title: 'Terms of Service',
    intro:
      'By using Toke Pals, you agree to these terms. Please read them before you buy a card or play a game.',
    sections: [
      {
        heading: 'The game',
        body: [
          'Toke Pals is a collection of 420 digital sticker cards on Algorand. Each card is a one-of-one asset.',
          'You can adopt cards, play mini-games, care for your cards and earn seeds.',
        ],
      },
      {
        heading: 'Card ownership',
        body: [
          'A card belongs to the wallet that holds it on-chain. If you send or sell a card, the new holder gets it.',
          'Game progress, such as Mastery, seeds and care bond, stays with the card on the game server.',
        ],
      },
      {
        heading: 'Purchases',
        body: [
          'Card sales are final. The price in ALGO is shown before you sign.',
          'Blockchain transactions cannot be reversed. Check the address and amount in your wallet before you sign.',
        ],
      },
      {
        heading: 'Fair play',
        body: [
          'Do not use scripts, bugs or other tricks to gain seeds, prizes or cards unfairly.',
          'We can adjust scores, seeds, rewards or card records to fix errors or abuse.',
        ],
      },
      {
        heading: 'Prizes and seeds',
        body: [
          'Seeds and prizes are part of the game. They have no promised cash value.',
          'We can change game rules, rewards and these terms at any time. Changes apply from the date shown below.',
        ],
      },
      {
        heading: 'No warranty',
        body: [
          'The game is provided as is. We do not promise that it is always available or free of errors.',
          'We are not responsible for losses caused by wallet access, network problems or third-party wallets.',
          'Cards are collectibles, not investments. This is not financial advice.',
        ],
      },
      {
        heading: 'Contact',
        body: ['Questions about these terms? Ask in the Toke Pals Discord.'],
      },
    ],
  },
  privacy: {
    label: 'Privacy Policy',
    title: 'Privacy Policy',
    intro:
      'This policy says what data Toke Pals uses. We keep it small and we do not sell it.',
    sections: [
      {
        heading: 'What we collect',
        body: [
          'Your public wallet address when you connect a wallet.',
          'Public on-chain data, such as card assets and transactions.',
          'Game data, such as owned cards, Mastery XP, seeds, care bond and cooldowns.',
          'Basic server logs from our hosting provider, such as IP address and browser type.',
          'Your Discord account only if you join the Discord. Discord has its own privacy policy.',
        ],
      },
      {
        heading: 'How we use it',
        body: [
          'To run the game, save your progress and show leaderboards.',
          'To keep the game fair and stop abuse.',
          'To post game news to our Discord channel. These posts never include wallet addresses.',
        ],
      },
      {
        heading: 'What we do not collect',
        body: [
          'We do not ask for your email, a password or your wallet recovery phrase.',
          'We never hold your private keys. We cannot move funds from your wallet without your signature.',
        ],
      },
      {
        heading: 'Storage and sharing',
        body: [
          'Game data is stored on our game server. Some data, such as Mastery and sound settings, is kept in your browser storage.',
          'On-chain data is public and permanent. Anyone can read it on an explorer.',
          'We do not sell your data. We share it only with our hosting provider or when the law requires it.',
        ],
      },
      {
        heading: 'Your choices',
        body: [
          'You can disconnect your wallet at any time.',
          'Ask in the Toke Pals Discord to delete the game data linked to your wallet. On-chain data cannot be deleted.',
        ],
      },
      {
        heading: 'Changes',
        body: ['We may update this policy. The date below shows the last change.'],
      },
    ],
  },
};

function LegalDoc({ docKey, onClose }) {
  const doc = DOCS[docKey];
  const closeRef = useRef(null);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    closeRef.current?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className="legal-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="legal-modal-title"
      >
        <button
          ref={closeRef}
          type="button"
          className="modal-close"
          onClick={onClose}
          aria-label={`Close ${doc.title}`}
        >
          ✕
        </button>
        <h2 id="legal-modal-title">{doc.title}</h2>
        <p className="legal-updated">Last updated: {LAST_UPDATED}</p>
        <p className="legal-intro">{doc.intro}</p>
        {doc.sections.map((section) => (
          <div key={section.heading} className="legal-section">
            <h3>{section.heading}</h3>
            {section.body.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function FooterLegal() {
  const [openDoc, setOpenDoc] = useState(null);

  return (
    <div className="footer-legal">
      <button
        type="button"
        className="footer-legal-link"
        onClick={() => setOpenDoc('terms')}
        aria-haspopup="dialog"
      >
        Terms of Service
      </button>
      <span aria-hidden="true">·</span>
      <button
        type="button"
        className="footer-legal-link"
        onClick={() => setOpenDoc('privacy')}
        aria-haspopup="dialog"
      >
        Privacy Policy
      </button>
      {openDoc && <LegalDoc docKey={openDoc} onClose={() => setOpenDoc(null)} />}
    </div>
  );
}
