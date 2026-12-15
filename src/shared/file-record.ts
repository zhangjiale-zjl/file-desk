export type FileRecord = {
  id: string; name: string; size: number; sha256: string;
  direction: 'to-external' | 'to-internal'; createdAt: string; verifiedAt?: string;
  chunkSize: number; chunkCount: number; groupCount: number; mime: string;
  contentKind?: 'file' | 'text' | 'image';
  uploadMode?: 'chunked' | 'direct';
};
