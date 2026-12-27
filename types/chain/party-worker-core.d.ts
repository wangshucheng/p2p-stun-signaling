export interface PartyWorkerHostOptions {
  postToMain: (msg: unknown) => void;
  clock?: () => number;
  autoLoop?: boolean;
}

export declare class PartyWorkerHost {
  constructor(options: PartyWorkerHostOptions);
  handleMainMessage(msg: { t: string } & Record<string, unknown>): void;
  pump(nowMs?: number): void;
}
