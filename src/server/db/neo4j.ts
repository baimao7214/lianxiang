/**
 * Neo4j 图数据库客户端
 *
 * 封装连接管理、查询执行、事务处理。
 */

import neo4j, { Driver, Session, Record } from "neo4j-driver";

class Neo4jClient {
  private driver: Driver | null = null;

  private getDriver(): Driver {
    if (!this.driver) {
      this.driver = neo4j.driver(
        process.env.NEO4J_URI ?? "bolt://localhost:7687",
        neo4j.auth.basic(
          process.env.NEO4J_USER ?? "neo4j",
          process.env.NEO4J_PASSWORD ?? "lianxiang_dev_password"
        ),
        {
          maxConnectionPoolSize: 50,
          connectionAcquisitionTimeout: 30_000,
        }
      );
    }
    return this.driver;
  }

  /**
   * 执行 Cypher 查询
   */
  async query<T = Record>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
    const session = this.getDriver().session();
    try {
      const result = await session.run(cypher, params);
      return result.records.map((r) => r.toObject() as unknown as T);
    } finally {
      await session.close();
    }
  }

  /**
   * 在事务中执行多个查询
   */
  async transaction<T>(
    fn: (tx: { run: (cypher: string, params?: Record<string, unknown>) => Promise<Record[]> }) => Promise<T>
  ): Promise<T> {
    const session = this.getDriver().session();
    try {
      return await session.executeWrite((tx) =>
        fn({
          run: async (cypher, params = {}) => {
            const result = await tx.run(cypher, params);
            return result.records;
          },
        })
      );
    } finally {
      await session.close();
    }
  }

  /**
   * 批量写入（使用 UNWIND 优化）
   */
  async batchUpsert(
    label: string,
    records: Record<string, unknown>[],
    mergeKey: string
  ): Promise<number> {
    const session = this.getDriver().session();
    try {
      const result = await session.run(
        `UNWIND $records AS record
         MERGE (n:${label} {${mergeKey}: record.${mergeKey}})
         ON CREATE SET n += record
         ON MATCH SET n += record
         RETURN count(n) as count`,
        { records }
      );
      return result.records[0]?.get("count")?.toNumber() ?? 0;
    } finally {
      await session.close();
    }
  }

  /**
   * 获取图谱统计信息
   */
  async getStats(): Promise<{
    entityCount: number;
    relationCount: number;
    typeDistribution: Record<string, number>;
  }> {
    const [entityCountResult, relationCountResult, typeResult] = await Promise.all([
      this.query("MATCH (e:Entity) RETURN count(e) as count"),
      this.query("MATCH ()-[r:RELATES]->() RETURN count(r) as count"),
      this.query(
        "MATCH (e:Entity) RETURN e.type as type, count(e) as count ORDER BY count DESC"
      ),
    ]);

    const typeDistribution: Record<string, number> = {};
    for (const row of typeResult) {
      typeDistribution[(row as any).type] = (row as any).count.toNumber();
    }

    return {
      entityCount: entityCountResult[0]?.count?.toNumber() ?? 0,
      relationCount: relationCountResult[0]?.count?.toNumber() ?? 0,
      typeDistribution,
    };
  }

  async close(): Promise<void> {
    await this.driver?.close();
    this.driver = null;
  }
}

export const neo4jClient = new Neo4jClient();
