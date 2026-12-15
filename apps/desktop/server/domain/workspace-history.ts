/** 最近工程目录的领域类型（存储由基础设施层实现）。 */
export interface RecentWorkspace {
  path: string;
  name: string;
  exists: boolean;
  lastUsedAt: number;
}
