export class UnionFind {
  private parent = new Map<string, string>();
  ensure(k: string) {
    if (!this.parent.has(k)) this.parent.set(k, k);
  }
  find(k: string): string {
    this.ensure(k);
    while (k !== this.parent.get(k)) {
      const grandparent = this.parent.get(this.parent.get(k)!)!;
      this.parent.set(k, grandparent);
      k = grandparent;
    }
    return k;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}
