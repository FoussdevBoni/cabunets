export function sumByKey<T extends object>(items: T[], key: keyof T): number {
    return items.reduce((total, item) => {
      const value = item[key];
      return total + (typeof value === 'number' ? value : 0);
    }, 0);
  }

