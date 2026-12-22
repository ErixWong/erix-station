// issue #1213 评审返修：`normalizePagination` 脏元数据兜底（`Number(null) === 0` 那一类）。
import { describe, expect, it } from 'vitest';
import { legacySinglePageMeta, normalizePagination } from './pagination';

const FALLBACK = { page: 2, pageSize: 10, itemCount: 7 };

describe('normalizePagination（§1.3 元数据归一化）', () => {
  it('合法元数据原样采用', () => {
    expect(normalizePagination({ page: 3, page_size: 20, total: 137, total_pages: 7 }, FALLBACK))
      .toEqual({ page: 3, page_size: 20, total: 137, total_pages: 7 });
  });

  it('缺键 / 旧后端 ⇒ 用请求值与条目数兜底，total_pages 由有效值重算', () => {
    expect(normalizePagination(undefined, { page: 1, pageSize: 10, itemCount: 12 }))
      .toEqual({ page: 1, page_size: 10, total: 12, total_pages: 2 });
    expect(normalizePagination(null, { page: 1, pageSize: 10, itemCount: 0 }))
      .toEqual({ page: 1, page_size: 10, total: 0, total_pages: 0 });
  });

  it('total_pages: null 不当 0（Number(null)===0 的坑）⇒ 由 total/page_size 算', () => {
    expect(normalizePagination({ total: 12, total_pages: null }, { page: 1, pageSize: 10, itemCount: 2 }))
      .toEqual({ page: 1, page_size: 10, total: 12, total_pages: 2 });
  });

  it('total_pages: 0 但 total: 12（自相矛盾）⇒ 重算为 2，不照抄 0', () => {
    expect(normalizePagination({ page: 1, page_size: 10, total: 12, total_pages: 0 }, FALLBACK))
      .toEqual({ page: 1, page_size: 10, total: 12, total_pages: 2 });
  });

  it('字符串数字 / 非整数 / 负值 / NaN 都算脏值 ⇒ 落到计算兜底', () => {
    expect(normalizePagination(
      { page: '2', page_size: '20', total: '12', total_pages: '3' } as unknown,
      FALLBACK,
    )).toEqual({ page: 2, page_size: 10, total: 7, total_pages: 1 });
    expect(normalizePagination(
      { page: -1, page_size: -5, total: -3, total_pages: -2 },
      FALLBACK,
    )).toEqual({ page: 2, page_size: 10, total: 7, total_pages: 1 });
    expect(normalizePagination(
      { page: 1.5, page_size: 2.5, total: NaN, total_pages: Infinity },
      FALLBACK,
    )).toEqual({ page: 2, page_size: 10, total: 7, total_pages: 1 });
  });

  it('total: 0 ⇒ total_pages 必须 0（哪怕服务端给了非 0）', () => {
    expect(normalizePagination({ page: 1, page_size: 10, total: 0, total_pages: 5 }, FALLBACK))
      .toEqual({ page: 1, page_size: 10, total: 0, total_pages: 0 });
  });

  it('total_pages 与 total/page_size 一致时才照抄（整除 / 向上取整都对）', () => {
    expect(normalizePagination({ page: 1, page_size: 5, total: 10, total_pages: 2 }, FALLBACK).total_pages).toBe(2);
    expect(normalizePagination({ page: 1, page_size: 5, total: 11, total_pages: 3 }, FALLBACK).total_pages).toBe(3);
  });
});

// issue #1213 评审返修：旧 `{ dirs }` 形状（无 items/pagination）的全量单页元数据。
describe('legacySinglePageMeta（旧形状全量单页）', () => {
  it('15 个条目 ⇒ page=1 / page_size=15 / total=15 / total_pages=1（不按请求的 10 造出 2 页）', () => {
    expect(legacySinglePageMeta(15)).toEqual({ page: 1, page_size: 15, total: 15, total_pages: 1 });
  });

  it('空列表 ⇒ total=0 / total_pages=0，page_size 仍 ≥ 1（不留 0 页也不除零）', () => {
    expect(legacySinglePageMeta(0)).toEqual({ page: 1, page_size: 1, total: 0, total_pages: 0 });
  });
});
