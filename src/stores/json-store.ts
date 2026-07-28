import { ShareOutError } from '../shareout-error';
import type { SdkClient } from '../core/sdk-client';

export class JsonStore {
  constructor(private sdk: SdkClient) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    try {
      const result = await this.sdk._internalFetch<{ key: string; value: T; updatedAt: string }>(
        `/json/${encodeURIComponent(key)}`
      );
      return result.value;
    } catch (e) {
      if (e instanceof ShareOutError && e.code === 'KEY_NOT_FOUND') {
        return null;
      }
      throw e;
    }
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    await this.sdk._internalFetch(`/json/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify(value),
    });
  }

  async delete(key: string): Promise<boolean> {
    try {
      await this.sdk._internalFetch(`/json/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
      return true;
    } catch (e) {
      if (e instanceof ShareOutError && e.code === 'KEY_NOT_FOUND') {
        return false;
      }
      throw e;
    }
  }

  async list(): Promise<string[]> {
    const result = await this.sdk._internalFetch<{ keys: string[]; count: number }>('/json');
    return result.keys;
  }

  async update<T = unknown>(key: string, fn: (prev: T | null) => T): Promise<T> {
    const prev = await this.get<T>(key);
    const next = fn(prev);
    await this.set(key, next);
    return next;
  }

  async exists(key: string): Promise<boolean> {
    const url = `${this.sdk._baseUrl}/v1/data/${this.sdk._artifactId}/json/${encodeURIComponent(key)}`;
    const response = await fetch(url, {
      method: 'HEAD',
      credentials: 'include',
    });
    return response.ok;
  }

  async clear(): Promise<void> {
    await this.sdk._internalFetch('/json', { method: 'DELETE' });
  }
}
