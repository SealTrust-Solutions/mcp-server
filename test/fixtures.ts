// Realistic API fixtures, copied field-for-field from the backend schemas
// (app/schemas/resolver.py, app/schemas/product_certificate.py and the
// response dicts in app/routes/{passport,dpp_vc}.py).

const UID_HASH = "0x" + "ab".repeat(32);
const MINT_TX = "0x" + "12".repeat(32);
const ANCHOR_TX = "0x" + "34".repeat(32);
const CONTRACT = "0x" + "56".repeat(20);

export const RESOLVE_BODY = {
  token_id: "123",
  uid_hash: UID_HASH,
  product_name: "Atelier Bag No. 7",
  brand_name: "Maison Demo",
  category_name: "Leather goods",
  sku: null,
  description: null,
  metadata_uri: null,
  created_at: "2026-05-12T09:30:00Z",
  tx_hash: MINT_TX,
  contract_address: CONTRACT,
  certificate: {
    certificate_number: "CERT-2026-0042",
    status: "active",
    issued_at: "2026-05-12T09:31:00Z",
    expires_at: null,
    issuer_name: "Maison Demo",
  },
  passport: {
    schema_version: "1.0",
    passport_version: 3,
    data: { productName: "Atelier Bag No. 7", countryOfOrigin: "FR" },
    published_at: "2026-05-20T08:00:00Z",
    data_hash: "9f2c" + "0".repeat(60),
  },
  media: [],
  events: [
    {
      event_type: "minted",
      description: null,
      occurred_at: "2026-05-12T09:30:00Z",
      actor_name: null,
    },
  ],
  merkle_anchor: {
    anchor_tx_hash: ANCHOR_TX,
    root: "0x" + "77".repeat(32),
    leaf_index: 4,
    leaf: "0x" + "88".repeat(32),
    proof: ["0x" + "99".repeat(32)],
  },
};

export const CERTIFICATE_BODY = {
  certificate_number: "CERT-2026-0042",
  status: "active",
  issued_at: "2026-05-12T09:31:00Z",
  expires_at: null,
  issuer_name: "Maison Demo",
  product_name: "Atelier Bag No. 7",
  brand_name: "Maison Demo",
  // `brand_id` a disparu du schéma public : une clé primaire interne sur une
  // route publique permet d'énumérer les marques. La fixture le portait encore
  // et jurait pourtant être copiée « champ pour champ » du backend.
  brand_logo_url: null,
  brand_primary_color: null,
  brand_hide_powered_by: false,
  custom_fields: { edition: "42/200" },
};

export const REVOKED_CERTIFICATE_BODY = {
  ...CERTIFICATE_BODY,
  status: "revoked",
};

// ST-1204: the API no longer serves `product_id` nor `brand_id` here.
export const PASSPORT_BODY = {
  id: 12,
  brand_code: "7K3QXW9M2A",
  schema_version: "1.0",
  passport_version: 3,
  data: { productName: "Atelier Bag No. 7", countryOfOrigin: "FR" },
  data_hash: "9f2c" + "0".repeat(60),
  visibility: "public",
  access_tier: "public",
  is_owner: false,
  published_at: "2026-05-20T08:00:00Z",
  product_name: "Atelier Bag No. 7",
  brand_name: "Maison Demo",
  gtin: "03614280000000",
  gs1_digital_link: "https://api.sealtrust.io/01/03614280000000/21/123",
};

export const PASSPORT_JSONLD_BODY = {
  "@context": ["https://schema.org", "https://gs1.org/voc/"],
  "@type": "Product",
  name: "Atelier Bag No. 7",
  countryOfOrigin: "FR",
};

export const PROOF_BODY = {
  passport_version: 3,
  data_hash: "9f2c" + "0".repeat(60),
  anchor: {
    chain: "base",
    chain_id: 8453,
    type: "merkle_batch",
    tx_hash: ANCHOR_TX,
    basescan_url: `https://basescan.org/tx/${ANCHOR_TX}`,
    merkle_root: "0x" + "77".repeat(32),
  },
  vc: {
    issued: true,
    vct: "https://sealtrust.io/credentials/dpp",
    issued_at: "2026-05-21T10:00:00Z",
  },
  verifications: {
    count: 4,
    last_verified_at: "2026-06-28T17:12:00Z",
  },
};

export const VC_VERIFY_BODY = {
  passport_id: 12,
  issuer: "did:web:maison-demo.example",
  vct: "https://sealtrust.io/credentials/dpp",
  key_version: 1,
  verified: true,
  error: null,
  credential_subject: { productName: "Atelier Bag No. 7" },
};

export { UID_HASH };
