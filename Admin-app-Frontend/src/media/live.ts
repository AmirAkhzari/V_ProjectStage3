let reader = (_productId: string, _distributorId: string | null): string | null => null;

export function readLiveImage(productId: string, distributorId: string | null) {
  return reader(productId, distributorId);
}

export function setLiveImageReader(fn: typeof reader) {
  reader = fn;
}
