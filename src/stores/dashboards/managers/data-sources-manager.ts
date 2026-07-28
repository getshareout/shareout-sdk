import type { SdkClient } from '../../../core/sdk-client';
import type { RealtimeDoc } from '../../realtime-doc';
import type { DataSource, FilterState } from '../types';

/**
 * Manages dashboard data sources: CRUD in the realtime doc, fetch/refresh,
 * in-memory cache, auto-refresh timers, and filter-aware data reads.
 */
export class DataSourcesManager {
  private dataCache = new Map<string, unknown[]>();
  private refreshTimers = new Map<string, ReturnType<typeof setInterval>>();
  private dataListeners = new Map<string, Set<(data: unknown[]) => void>>();
  private autoRefreshEnabled = true;

  constructor(
    private doc: RealtimeDoc,
    private sdk: SdkClient,
    private dashboardId: string,
  ) {}

  list(): DataSource[] {
    const sources = this.doc.map<DataSource>('dataSources');
    return Object.values(sources.toJSON() as unknown as Record<string, DataSource>);
  }

  get(id: string): DataSource | null {
    const sources = this.doc.map<DataSource>('dataSources');
    return (sources.get(id) as unknown as DataSource) || null;
  }

  add(config: Omit<DataSource, 'id'>): DataSource {
    const id = `ds-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const source: DataSource = { id, ...config };
    const sources = this.doc.map<DataSource>('dataSources');
    sources.set(id, source as unknown as DataSource);

    if (source.refreshInterval && this.autoRefreshEnabled) {
      this.startAutoRefresh(id, source.refreshInterval);
    }
    return source;
  }

  update(id: string, changes: Partial<DataSource>): void {
    const sources = this.doc.map<DataSource>('dataSources');
    const existing = sources.get(id) as unknown as DataSource;
    if (existing) {
      const updated = { ...existing, ...changes };
      sources.set(id, updated as unknown as DataSource);

      if (changes.refreshInterval !== undefined) {
        this.stopAutoRefresh(id);
        if (changes.refreshInterval && this.autoRefreshEnabled) {
          this.startAutoRefresh(id, changes.refreshInterval);
        }
      }
    }
  }

  delete(id: string): boolean {
    const sources = this.doc.map<DataSource>('dataSources');
    const existed = sources.has(id);
    if (existed) {
      sources.delete(id);
      this.stopAutoRefresh(id);
      this.dataCache.delete(id);
      this.dataListeners.delete(id);
    }
    return existed;
  }

  async refresh(id: string): Promise<void> {
    const source = this.get(id);
    if (!source) return;

    let data: unknown[] = [];

    try {
      switch (source.type) {
        case 'static':
          data = source.config.data || [];
          break;
        case 'api':
          if (source.config.url) {
            const response = await fetch(source.config.url, {
              method: source.config.method || 'GET',
              headers: source.config.headers,
              body: source.config.body ? JSON.stringify(source.config.body) : undefined,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const json = await response.json();
            data = Array.isArray(json) ? json : json.data || [json];
          }
          break;
        case 'shareout':
          if (source.config.tableId) {
            const table = this.sdk.table(source.config.tableId);
            data = await table.find().limit(1000).exec();
          }
          break;
        case 'sql':
          if (source.config.connectionId && source.config.query) {
            const connection = this.sdk.connection(source.config.connectionId);
            const result = await connection.query(source.config.query);
            data = Array.isArray(result) ? result : [];
          }
          break;
      }

      this.dataCache.set(id, data);
      this.update(id, { lastRefreshed: new Date().toISOString() });
      this.notifyListeners(id, data);
    } catch (error) {
      console.error(`Failed to refresh data source ${id}:`, error);
      throw error;
    }
  }

  async refreshAll(): Promise<void> {
    const sources = this.list();
    await Promise.all(sources.map(s => this.refresh(s.id)));
  }

  getData(id: string): unknown[] {
    return this.dataCache.get(id) || [];
  }

  getFilteredData(id: string, filters: FilterState): unknown[] {
    const data = this.getData(id);
    if (Object.keys(filters).length === 0) return data;

    return data.filter(row => {
      const record = row as Record<string, unknown>;
      for (const [key, filterValue] of Object.entries(filters)) {
        const fieldValue = record[key];

        if (typeof filterValue === 'string') {
          if (fieldValue !== filterValue) return false;
        } else if (Array.isArray(filterValue)) {
          if (!filterValue.includes(fieldValue as string)) return false;
        } else if (typeof filterValue === 'object' && filterValue !== null) {
          if ('from' in filterValue && 'to' in filterValue) {
            const dateVal = new Date(fieldValue as string).getTime();
            const from = new Date(filterValue.from).getTime();
            const to = new Date(filterValue.to).getTime();
            if (dateVal < from || dateVal > to) return false;
          } else if ('min' in filterValue && 'max' in filterValue) {
            const numVal = Number(fieldValue);
            if (numVal < filterValue.min || numVal > filterValue.max) return false;
          }
        }
      }
      return true;
    });
  }

  observe(id: string, handler: (data: unknown[]) => void): () => void {
    if (!this.dataListeners.has(id)) {
      this.dataListeners.set(id, new Set());
    }
    this.dataListeners.get(id)!.add(handler);

    const currentData = this.getData(id);
    if (currentData.length > 0) handler(currentData);

    return () => {
      this.dataListeners.get(id)?.delete(handler);
    };
  }

  private notifyListeners(id: string, data: unknown[]): void {
    const listeners = this.dataListeners.get(id);
    if (listeners) {
      for (const handler of listeners) {
        try { handler(data); } catch (e) { console.error('Data listener error:', e); }
      }
    }
  }

  private startAutoRefresh(id: string, intervalSeconds: number): void {
    this.stopAutoRefresh(id);
    const timer = setInterval(() => {
      this.refresh(id).catch(console.error);
    }, intervalSeconds * 1000);
    this.refreshTimers.set(id, timer);
  }

  private stopAutoRefresh(id: string): void {
    const timer = this.refreshTimers.get(id);
    if (timer) {
      clearInterval(timer);
      this.refreshTimers.delete(id);
    }
  }

  startAllAutoRefresh(): void {
    this.autoRefreshEnabled = true;
    for (const source of this.list()) {
      if (source.refreshInterval) {
        this.startAutoRefresh(source.id, source.refreshInterval);
      }
    }
  }

  stopAllAutoRefresh(): void {
    this.autoRefreshEnabled = false;
    for (const id of this.refreshTimers.keys()) {
      this.stopAutoRefresh(id);
    }
  }

  destroy(): void {
    this.stopAllAutoRefresh();
    this.dataListeners.clear();
    this.dataCache.clear();
  }
}
