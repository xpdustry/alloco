declare global {
  // React reads this global to know it runs under a test; set directly so vi.unstubAllGlobals() never clears it.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export {};
