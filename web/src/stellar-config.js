// AjoBook on Stellar: where the book lives.
//
// `circles` is the contract ID (C…) of the deployed AjoCircle contract that
// the page opens by default. A `?book=C…` link opens a different book, and
// `?book=new` shows the one-time setup screen to start another one.
// Deploy a fresh book with `npm run deploy:stellar` (see scripts/deploy.mjs).
export const STELLAR = {
  // Stellar testnet, kept in test XLM (deployed 30 Nov 2026)
  circles: "CCQLOBRI7IKID57LCR6HJNQ4MJTEXSAFPJMSGN74PKSZTXU3AM5Q22PN",
};

// The same contract, kept in test USDC:
// https://plutodev1.github.io/ajo_monad/stellar.html?book=CCRQZ65VWIE5YODRWKLKNMB7EYOIPZBJCLZWIHXWTBYNHWV67FPCHXQJ
