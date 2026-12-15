export interface ImControlScope {
  nativeClient: boolean;
  onlyIfUnconfigured?: boolean;
  assertWritable(): void;
  assertDelivery?(): void;
}
