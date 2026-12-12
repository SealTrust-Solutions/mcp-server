// ---------------------------------------------------------------------------
// Response shapes of the SealTrust public API, as returned by the backend.
//
// Every field below mirrors a field the public read-only API declares in its
// own response schemas — nothing aspirational.
// ---------------------------------------------------------------------------

/** GET /resolve/{identifier} → certificate (latest active only). */
export interface ResolvedCertificate {
  certificate_number: string;
  status: string;
  issued_at: string;
  expires_at: string | null;
  issuer_name: string | null;
}

/** GET /resolve/{identifier} → passport (public tier only, the same data as an anonymous GET /passport). */
export interface ResolvedPassport {
  schema_version: string;
  passport_version: number;
  data: Record<string, unknown>;
  published_at: string | null;
  data_hash: string | null;
}

/** No `id`: lists are keyed by position. */
export interface ResolvedMedia {
  file_name: string;
  media_type: string;
  url: string;
  alt_text: string | null;
}

/** No `id`: lists are keyed by position. */
export interface ResolvedEvent {
  event_type: string;
  description: string | null;
  occurred_at: string;
  actor_name: string | null;
}

/** Merkle membership proof for products in a batch anchored on Base L2. */
export interface ResolvedMerkleAnchor {
  anchor_tx_hash: string;
  root: string;
  leaf_index: number;
  leaf: string;
  proof: string[];
}

/**
 * Merkle membership proof for a PASSPORT anchored on Base L2.
 *
 * Distinct from ``ResolvedMerkleAnchor``, which anchors a batch of PRODUCTS.
 * A passport can be anchored while the product batch is not, and reading only
 * the product anchor answers "is it anchored on Base?" with a false no.
 */
export interface ResolvedPassportAnchor {
  tx_hash: string;
  basescan_url: string | null;
  merkle_root: string;
  /**
   * Heure d'envoi de la transaction, pas d'inclusion dans un bloc. Le serveur
   * l'ecrit au moment de l'envoi, avant tout recu on-chain. La date opposable
   * est `block_timestamp`.
   */
  anchored_at: string | null;
  /** Quand le recu on-chain a ete lu. Detail d'exploitation, pas une date a afficher. */
  confirmed_at: string | null;
  /** L'instant ou la chaine a scelle le bloc. C'est la date opposable. */
  block_timestamp: string | null;
  /** Bloc dans lequel la transaction a ete incluse. */
  block_number: number | null;
  passport_version: number | null;
  data_hash_matches: boolean | null;
}

/** GET /resolve/{identifier} — universal resolver response. */
export interface ResolvedProduct {
  token_id: string | null;
  uid_hash: string | null;
  product_name: string | null;
  brand_name: string | null;
  category_name: string | null;
  sku: string | null;
  description: string | null;
  metadata_uri: string | null;
  created_at: string | null;
  tx_hash: string | null;
  contract_address: string | null;
  certificate: ResolvedCertificate | null;
  passport: ResolvedPassport | null;
  media: ResolvedMedia[];
  events: ResolvedEvent[];
  merkle_anchor: ResolvedMerkleAnchor | null;
  passport_anchor: ResolvedPassportAnchor | null;
}

/** GET /certificate/{identifier} — public certificate view. */
export interface CertificatePublic {
  certificate_number: string;
  status: string;
  issued_at: string;
  expires_at: string | null;
  issuer_name: string | null;
  product_name: string | null;
  brand_name: string | null;
  /**
   * `brand_id` is deliberately NOT here.
   *
   * It was removed from the public schema because an internal auto-increment
   * primary key on a public route lets anyone enumerate brands, and
   * `brand_name` already identifies the brand for display. Declaring it here
   * promised a field the API is never going to send again.
   *
   * The brand's look is served instead, because the page that shows a
   * certificate needs it and can no longer fetch it by id.
   */
  brand_logo_url: string | null;
  brand_primary_color: string | null;
  /** SealTrust Inside: hide the "Powered by SealTrust" mention. */
  brand_hide_powered_by: boolean;
  custom_fields: Record<string, unknown> | null;
}

/** GET /passport/{identifier} — published passport (default JSON format). */
export interface PassportResponse {
  /**
   * The passport row's id, kept because the anchored Merkle leaf commits to
   * it. `product_id` and `brand_id`, two internal keys, are no longer served:
   * the brand is `brand_code`, the unit its serial.
   */
  id: number;
  /** The brand's public code. */
  brand_code: string | null;
  schema_version: string;
  passport_version: number;
  data: Record<string, unknown>;
  data_hash: string | null;
  visibility: string;
  access_tier: string;
  /** The tiers this caller may ask for; absent on an older API. */
  available_tiers?: string[];
  is_owner: boolean;
  published_at: string | null;
  product_name: string | null;
  brand_name: string | null;
  gtin: string | null;
  gs1_digital_link: string | null;
}

/** GET /passport/{identifier}/proof → anchor block (only real data, fields omitted when absent). */
export interface PassportProofAnchor {
  chain: "base";
  chain_id: 8453;
  type: "merkle_batch" | "mint_transaction";
  tx_hash: string;
  basescan_url: string;
  merkle_root?: string;
}

/** GET /passport/{identifier}/proof — public proof summary. */
export interface PassportProof {
  passport_version: number;
  data_hash?: string;
  anchor?: PassportProofAnchor;
  vc: {
    issued: boolean;
    vct?: string;
    issued_at?: string;
  };
  verifications?: {
    count: number;
    last_verified_at: string | null;
  };
}

/** GET /passport/{identifier}/vc/verify — SD-JWT-VC verification result. */
export interface VcVerifyResponse {
  passport_id: number;
  issuer: string | null;
  vct: string;
  key_version: number | null;
  verified: boolean;
  error: string | null;
  credential_subject: Record<string, unknown> | null;
  /** On a model or lot passport only, ``model`` or ``batch``. */
  level?: "model" | "batch";
  gtin?: string;
  /** On a lot passport only: the lot number, as printed. */
  batch_code?: string;
}
