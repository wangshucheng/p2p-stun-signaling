export interface BrowserSettlementBundle {
  chainId: string;
  contract: string;
  descriptorJson: object;
  settlement: object;
  digest: string;
  stateRoot: string;
}

export declare function buildBrowserSettlementBundle(args: {
  descriptor: object;
  payload: object;
  stateRoot: string;
  chainId: string | number | bigint;
  contract: string;
  rewardScale?: string | number | bigint;
  playerPool?: string | number | bigint;
  expectedTotalFee?: string | number | bigint;
  expectedChainTotalFee?: string | number | bigint;
}): BrowserSettlementBundle;

export declare function signBrowserSettlement(args: { digest: string; privateKey: string }): { signature: string; signer: string };

export declare function settlementExportJson(bundle: BrowserSettlementBundle, sigs?: Record<string, string>): string;
