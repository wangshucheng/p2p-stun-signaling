export interface PartyWorkerHostOptions {
  postToMain: (msg: unknown) => void;
  clock?: () => number;
  autoLoop?: boolean;
  [key: string]: unknown;
}

export declare class PartyWorkerHost {
  constructor(options: PartyWorkerHostOptions);
  handleMainMessage(msg: unknown): void;
  pump(nowMs?: number): void;
}
