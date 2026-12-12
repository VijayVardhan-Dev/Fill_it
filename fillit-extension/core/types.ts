/** A field the extension knows how to fill with a native value setter. */
export type FillableField = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

export type PersonaId = string;

/**
 * The extractor keeps evidence in separate rings so matching can prefer a
 * real label over nearby copy, and nearby copy over a broad section heading.
 */
export interface FieldContext {
  fieldType: string;
  isDropdownField: boolean;
  autocomplete: string;
  name: string;
  id: string;
  explicitText: string[];
  nearbyText: string[];
  sectionText: string[];
  helperText: string[];
  errorText: string[];
  pageTitle: string;
  pageCompany: string;
  fileConstraints?: FileConstraints;
}

export interface FileConstraints {
  maxSizeKB: number | null;
  allowedFormats: string[];
  suggestedCategory: string;
}

export interface VaultDocument {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  dataUrl: string;
  category: string;
  createdAt: number;
  updatedAt: number;
}

export interface MutatedFileResult {
  file: File;
  originalSize: number;
  finalSize: number;
  operations: string[];
}

export type AiProvider = 'gemini' | 'groq' | 'local';

export interface AiConfig {
  provider: AiProvider;
  apiKey: string;
  model: string;
}

export interface PageContextPacket {
  fieldLabel: string;
  fieldType: string;
  constraints: string[];
  helperText: string[];
  errorText: string[];
  pageTitle: string;
  pageCompany: string;
}

export interface AiFieldExplanation {
  summary: string;
  whatToWrite: string;
  tips: string[];
  privacyNote: string;
}

export interface TextareaDraft {
  id: string;
  label: 'Technical Focus' | 'Concise Pitch' | 'Founder/Impact Angle';
  value: string;
}

export type ProfileField =
  | 'fullName'
  | 'firstName'
  | 'lastName'
  | 'email'
  | 'phone'
  | 'phoneE164'
  | 'phoneNational'
  | 'city'
  | 'state'
  | 'country'
  | 'streetAddress'
  | 'company'
  | 'jobTitle'
  | 'website'
  | 'github'
  | 'linkedin'
  | 'portfolio'
  | 'degree'
  | 'school'
  | 'cgpa'
  | 'graduationDate'
  | 'startDate'
  | 'dateOfBirth'
  | 'yearsExperience'
  | 'bio';

export interface Persona {
  id: PersonaId;
  name: string;
  headline: string;
  /** Local, fictional values used to exercise Sprint 1 without a backend. */
  profile: Record<ProfileField, string>;
}

export interface ProjectItem {
  id: string;
  name: string;
  role: string;
  description: string;
  url: string;
  technologies: string[];
  startDate: string;
  endDate: string;
}

export interface LearnedField {
  id: string;
  personaId: PersonaId;
  label: string;
  value: string;
  fieldType: string;
  source: string;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeGraph {
  version: number;
  updatedAt: number;
  isUserModified: boolean;
  activePersonaId: PersonaId;
  personas: Persona[];
  projects: ProjectItem[];
  learnedFields: LearnedField[];
}

export interface BridgeConfig {
  lanRelayUrl: string;
  autoDownload: boolean;
}

export type BridgeConnectionState =
  | 'idle'
  | 'connecting'
  | 'waiting'
  | 'peer_connected'
  | 'receiving'
  | 'reconnecting'
  | 'error';

export interface BridgeSessionState {
  sessionId: string;
  keyBase64: string;
  relayUrl: string;
  bridgeUrl: string;
  transportMode: 'lan' | 'unconfigured';
  connectionState: BridgeConnectionState;
  peerConnected: boolean;
  transferProgress: number;
  activeFileName: string;
  lastError: string;
  updatedAt: number;
}

export interface ReceivedFileMeta {
  id: string;
  transferId: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  createdAt: number;
  savedToVault: boolean;
}

export interface VaultFileMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  category: string;
  createdAt: number;
  updatedAt: number;
}

export interface SerializedBridgeFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  base64: string;
}

export interface EncryptedEnvelope {
  encrypted: true;
  ivB64: string;
  ctB64: string;
}

export interface VaultLockMeta {
  enabled: boolean;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltB64: string;
  verifierIvB64: string;
  verifierCtB64: string;
  updatedAt: number;
}

export interface VaultLockStatus {
  enabled: boolean;
  locked: boolean;
}

export interface FillitBackupDocument {
  id: string;
  name: string;
  mimeType: string;
  category: string;
  createdAt: number;
  updatedAt: number;
  base64: string;
}

export interface FillitBackupPayload {
  graph: KnowledgeGraph;
  aiConfig?: AiConfig;
  documents: FillitBackupDocument[];
}

export interface EncryptedBackupFile {
  format: 'fillit-backup';
  version: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltB64: string;
  ivB64: string;
  ctB64: string;
  createdAt: number;
}

export type MessageType =
  | 'SAVE_LEARNED_FIELD'
  | 'UPDATE_GRAPH'
  | 'RESET_DEFAULT_GRAPH'
  | 'GET_GRAPH'
  | 'GET_AI_CONFIG'
  | 'SET_AI_CONFIG'
  | 'GET_VAULT_STATUS'
  | 'ENABLE_VAULT_LOCK'
  | 'UNLOCK_VAULT'
  | 'LOCK_VAULT'
  | 'DISABLE_VAULT_LOCK'
  | 'EXPORT_ENCRYPTED_BACKUP'
  | 'IMPORT_ENCRYPTED_BACKUP'
  | 'ASK_AI_COPILOT'
  | 'GENERATE_TEXTAREA_DRAFTS'
  | 'PARSE_RESUME_TEXT'
  | 'GET_BRIDGE_STATE'
  | 'START_BRIDGE_SESSION'
  | 'RESET_BRIDGE_SESSION'
  | 'GET_BRIDGE_CONFIG'
  | 'SET_BRIDGE_CONFIG'
  | 'LIST_BRIDGE_FILES'
  | 'GET_BRIDGE_FILE_DATA'
  | 'DELETE_RECEIVED_FILE'
  | 'SAVE_RECEIVED_TO_VAULT'
  | 'DOWNLOAD_RECEIVED_FILE'
  | 'SAVE_VAULT_FILE'
  | 'DELETE_VAULT_FILE'
  | 'OPEN_VAULT'
  | 'NOTIFY_FILES_CHANGED'
  | 'OFFSCREEN_CREATE_BLOB_URL'
  | 'BRIDGE_STATE_CHANGED'
  | 'RECEIVED_FILES_CHANGED'
  | 'VAULT_STATUS_CHANGED';

export interface SaveLearnedFieldMessage {
  type: 'SAVE_LEARNED_FIELD';
  field: Omit<LearnedField, 'id' | 'createdAt' | 'updatedAt'>;
}

export interface RuntimeMessage {
  type: MessageType;
  graph?: KnowledgeGraph;
  field?: SaveLearnedFieldMessage['field'];
  packet?: PageContextPacket;
  prompt?: string;
  draft?: string;
  refinement?: 'Shorter' | 'More Technical' | 'Formal';
  resumeText?: string;
  bridgeConfig?: Partial<BridgeConfig>;
  bridgeState?: BridgeSessionState;
  aiConfig?: AiConfig;
  passphrase?: string;
  backupFile?: EncryptedBackupFile;
  fileSource?: 'received' | 'vault';
  fileId?: string;
  filePayload?: {
    id?: string;
    name: string;
    mimeType: string;
    size: number;
    category?: string;
    lastModified?: number;
    base64: string;
  };
}

export interface SuggestionOption {
  id: string;
  label: string;
  value: string;
  source: string;
  personaId: PersonaId;
  kind?: 'profile' | 'learned' | 'project';
  projectId?: string;
}
