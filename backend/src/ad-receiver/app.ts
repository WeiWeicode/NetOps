/**
 * netops-ad-receiver 的 HTTP 介面(AD-1;docs/AD-AGENT-PLAN.md §4.1、§7)。DC Agent 直連(明文 HTTP,需求方 2026-11-23 決定),
 * 不是 Gateway 上游(D24):不接 setupGateway、不註冊路由、不讀 X-Internal-Token。
 *
 *   POST /ad/v1/logs       批次事件(≤ 1,000 筆、≤ 4 MB)→ 依水位去重後寫 Stream netops:ad:log:events
 *   POST /ad/v1/directory  目錄快照分段(≤ 500 筆、gzip、解壓上限 8 MB)→ 白名單再過濾、runId+segment 冪等寫 Stream netops:ad:dir
 *   POST /ad/v1/heartbeat  每 15 秒心跳(≤ 64 KB)→ netops:ad:heartbeat:{computer}、netops:ad:computers、Watchdog 事件清單、directoryResync
 *   GET  /healthz          容器健康檢查(不需 Token、不碰 Redis)
 *
 * 認證(H3):標頭 X-NetOps-Ad-Token,每台 DC 一把;在讀 body 之前檢查(onRequest),沒有有效 Token 不解析內容。
 * 內容的 computer / domain 和 Token 對應的 DC 不一致回 403。錯誤格式 { code, message, requestId }(AGENT.md §8),不回堆疊。
 * 日誌一行 JSON,不含 Token、事件內容與訊息。
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AdReceiverRedis } from '../infra/redis/ad-receiver.js';
import {
  DIRECTORY_COMPRESSED_LIMIT,
  DIRECTORY_MAX_DECOMPRESSED_BYTES,
  gunzipLimited,
  parseDirectoryPayload,
} from './directory-payload.js';
import type { MirrorAcceptConfig } from './config.js';
import {
  buildMirrorDirectoryBody,
  buildMirrorHeartbeatBody,
  buildMirrorLogsBody,
  MIRROR_COMPUTER_HEADER,
  MIRROR_TOKEN_HEADER,
  type AdMirror,
} from './mirror.js';
import { checkIdentity, HEARTBEAT_BODY_LIMIT, LOGS_BODY_LIMIT, parseHeartbeat, parseLogs, PayloadError } from './payload.js';
import { verifyMirrorToken, type DcIdentity, type TokenTable } from './tokens.js';

export type Log = (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;

export interface AdReceiverDeps {
  tokens: TokenTable;
  redis: AdReceiverRedis;
  log: Log;
  now?: () => number;
  /** 每台 DC 每分鐘最多幾個請求(測試用;預設 MAX_REQUESTS_PER_MINUTE) */
  maxRequestsPerMinute?: number;
  /** 正式區背景轉送器(僅 GW_ENV=prod 且啟用時設定) */
  mirror?: AdMirror | null;
  /** 測試區轉送接收驗證(僅 GW_ENV=test 且啟用時設定) */
  mirrorAccept?: MirrorAcceptConfig | null;
}

export const TOKEN_HEADER = 'x-netops-ad-token';
/**
 * 每台 DC 每分鐘的請求上限:正常每 3–5 秒一批 + 每 15 秒心跳 ≈ 每分鐘 24 個;離線後補送時一批收到 200 才送下一批,
 * 120 留 5 倍餘裕。超過回 429,Agent 退避後重送同一批(不移水位,不掉資料)
 */
export const MAX_REQUESTS_PER_MINUTE = 120;
/** 同一種警告每分鐘最多記一次(Token 錯誤被灌時不洗日誌) */
const LOG_THROTTLE_MS = 60_000;

declare module 'fastify' {
  interface FastifyRequest {
    dc?: DcIdentity;
  }
}

class RedisUnavailable extends Error {
  constructor(cause: unknown) {
    super(String((cause as Error)?.message ?? cause).slice(0, 200));
  }
}

function send(reply: FastifyReply, req: FastifyRequest, status: number, code: string, message: string) {
  return reply.code(status).send({ code, message, requestId: req.id });
}

export function buildAdReceiverApp(deps: AdReceiverDeps): FastifyInstance {
  const now = deps.now ?? Date.now;
  const lastWarn = new Map<string, { at: number; skipped: number }>();
  const warn = (kind: string, msg: string, extra: Record<string, unknown> = {}) => {
    const t = now();
    const s = lastWarn.get(kind);
    if (s && t - s.at < LOG_THROTTLE_MS) {
      s.skipped++;
      return;
    }
    lastWarn.set(kind, { at: t, skipped: 0 });
    deps.log('warn', msg, { ...extra, ...(s?.skipped ? { skippedSimilar: s.skipped } : {}) });
  };

  // 固定一分鐘的視窗計數(單一容器,程序內即可)
  const perMinute = deps.maxRequestsPerMinute ?? MAX_REQUESTS_PER_MINUTE;
  const windows = new Map<string, { start: number; n: number }>();
  const limiter = (computer: string): boolean => {
    const t = now();
    const w = windows.get(computer);
    if (!w || t - w.start >= 60_000) {
      windows.set(computer, { start: t, n: 1 });
      return true;
    }
    return ++w.n <= perMinute;
  };

  const app = Fastify({
    logger: false,
    bodyLimit: LOGS_BODY_LIMIT,
    // 慢速傳送佔住連線:整個請求 30 秒內要完成
    requestTimeout: 30_000,
    genReqId: () => randomUUID(),
    // 來源由主機防火牆限制,容器看到的是 Docker 閘道:不信任任何轉送標頭
    trustProxy: false,
    return503OnClosing: true,
  });

  app.setNotFoundHandler((req, reply) => send(reply, req, 404, 'NETOPS_AD_NOT_FOUND', '路徑不存在'));
  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof PayloadError) {
      return send(reply, req, err.status, err.code, err.message);
    }
    const fe = err as { statusCode?: number; code?: string };
    // Fastify 的內建錯誤(超過大小、不是 JSON、JSON 壞掉);訊息不回原文(可能帶內容)
    const status = fe.statusCode ?? 500;
    if (status === 413) return send(reply, req, 413, 'NETOPS_AD_PAYLOAD_TOO_LARGE', '內容超過大小上限');
    if (status === 415) return send(reply, req, 415, 'NETOPS_AD_UNSUPPORTED_MEDIA_TYPE', 'Content-Type 必須是 application/json');
    if (status >= 400 && status < 500) return send(reply, req, 400, 'NETOPS_AD_BAD_REQUEST', '內容不是合法的 JSON');
    deps.log('error', '非預期錯誤', { requestId: req.id, code: fe.code ?? '' });
    return send(reply, req, 500, 'NETOPS_AD_INTERNAL', '伺服器錯誤');
  });

  // 先驗 Token 再讀 body(未授權的請求不解析 4 MB 內容)
  // 預設拒絕:只有 /healthz 不驗 Token(依路由比對的結果判斷,不看原始 URL:/%61d/… 這類編碼路徑會被路由器解碼,資安審查 H1)
  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'GET' && req.routeOptions.url === '/healthz') return;
    const rawMirrorToken = req.headers[MIRROR_TOKEN_HEADER];
    let dc: DcIdentity | null = null;

    if (rawMirrorToken !== undefined) {
      // 轉送模式(僅測試區 GW_ENV=test 且已設定 NETOPS_AD_MIRROR_ACCEPT_TOKEN_FILE 時開放)
      if (!deps.mirrorAccept) {
        warn('mirror:disabled', '未啟用轉送接收,拒收轉送請求', { requestId: req.id, path: req.routeOptions.url ?? '' });
        return send(reply, req, 403, 'NETOPS_AD_MIRROR_FORBIDDEN', '此環境不接受轉送請求');
      }
      const mirrorToken = Array.isArray(rawMirrorToken) ? undefined : rawMirrorToken;
      if (!verifyMirrorToken(mirrorToken, deps.mirrorAccept.tokenHash)) {
        warn('mirror:token', '轉送 Token 無效,拒收', { requestId: req.id, path: req.routeOptions.url ?? '' });
        return send(reply, req, 401, 'NETOPS_AD_TOKEN_INVALID', 'X-NetOps-Ad-Mirror-Token 無效或缺少');
      }
      const rawComputer = req.headers[MIRROR_COMPUTER_HEADER];
      const computer = Array.isArray(rawComputer) ? undefined : rawComputer?.trim();
      if (!computer || !deps.mirrorAccept.allowedComputers.has(computer.toUpperCase())) {
        warn('mirror:computer', '轉送 DC 不在允許清單內,拒收', { requestId: req.id, path: req.routeOptions.url ?? '' });
        return send(reply, req, 403, 'NETOPS_AD_MIRROR_FORBIDDEN', '轉送目標 DC 不在允許清單內');
      }
      // 身分(computer / domain)一律以測試區 DC Token 對應表為準
      dc = deps.tokens.byComputer(computer);
      if (!dc) {
        warn('mirror:unknown-dc', '轉送 DC 不在測試區 Token 對應表內,拒收', { requestId: req.id, path: req.routeOptions.url ?? '' });
        return send(reply, req, 403, 'NETOPS_AD_MIRROR_FORBIDDEN', '轉送目標 DC 未在對應表登記');
      }
    } else {
      const raw = req.headers[TOKEN_HEADER];
      dc = deps.tokens.lookup(Array.isArray(raw) ? undefined : raw);
      if (!dc) {
        warn('token', 'DC Token 無效或缺少,拒收', { requestId: req.id, path: req.routeOptions.url ?? '' });
        return send(reply, req, 401, 'NETOPS_AD_TOKEN_INVALID', 'X-NetOps-Ad-Token 無效或缺少');
      }
    }
    // 每台 DC 每分鐘的請求數上限(Token 外洩時限制灌入量,保護和 netops-pa 共用的 netops-redis;資安審查 M1)
    if (!limiter(dc.computer)) {
      warn(`rate:${dc.computer}`, 'DC 請求過於頻繁,暫時拒收', { requestId: req.id, computer: dc.computer });
      return send(reply.header('retry-after', '60'), req, 429, 'NETOPS_AD_RATE_LIMITED', '請求過於頻繁,請稍後重送');
    }
    req.dc = dc;
  });

  /** Redis 呼叫(寫入與讀水位):失敗標成 RedisUnavailable(回 503 讓 Agent 重送);其他例外是程式錯誤,回 500(code review M3) */
  const redisCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      throw new RedisUnavailable(e);
    }
  };

  const handle = async <T>(req: FastifyRequest, reply: FastifyReply, run: (dc: DcIdentity, body: Record<string, unknown>) => Promise<T>) => {
    const dc = req.dc;
    // onRequest 一定會設;沒有就拒絕(防禦:之後改路由或 hook 時不會變成身分繞過)
    if (!dc) return send(reply, req, 401, 'NETOPS_AD_TOKEN_INVALID', 'X-NetOps-Ad-Token 無效或缺少');
    try {
      return await run(dc, checkIdentity(req.body, dc));
    } catch (e) {
      if (e instanceof PayloadError) {
        warn(`payload:${dc.computer}:${e.code}`, 'AD 上傳內容被拒', { requestId: req.id, computer: dc.computer, code: e.code, reason: e.message });
        return send(reply, req, e.status, e.code, e.message);
      }
      if (e instanceof RedisUnavailable) {
        // Redis 斷線等:回 503,Agent 不移動水位、退避後重送同一批
        warn('redis', 'Redis 存取失敗', { requestId: req.id, computer: dc.computer, error: e.message });
        return send(reply, req, 503, 'NETOPS_AD_UNAVAILABLE', '暫時無法接收,請稍後重送');
      }
      warn('internal', '非預期錯誤', { requestId: req.id, computer: dc.computer, error: String((e as Error)?.message ?? e).slice(0, 200) });
      return send(reply, req, 500, 'NETOPS_AD_INTERNAL', '伺服器錯誤');
    }
  };

  app.post('/ad/v1/logs', async (req, reply) =>
    handle(req, reply, async (dc, body) => {
      const parsed = parseLogs(body, dc);
      const r = await redisCall(() => deps.redis.acceptEvents(dc.computer, parsed.events, now()));
      if (parsed.rejectedCount) warn(`rejected:${dc.computer}`, 'AD 事件有格式錯誤的筆數(已略過)', { requestId: req.id, computer: dc.computer, rejected: parsed.rejectedCount, first: parsed.rejected[0] });
      // N12: 只在正式區成功寫入 Redis 後非同步轉送「實際被接受(非重複)」的事件子集
      const mirrorEvents = r.acceptedEvents ?? (r.accepted > 0 ? parsed.events : []);
      if (deps.mirror && mirrorEvents.length > 0) {
        const agentVersion = typeof body.agentVersion === 'string' ? body.agentVersion : undefined;
        deps.mirror.enqueue({
          kind: 'logs',
          computer: dc.computer,
          count: mirrorEvents.length,
          json: buildMirrorLogsBody(dc, agentVersion, mirrorEvents),
        });
      }
      return { accepted: r.accepted, duplicates: r.duplicates, rejected: parsed.rejectedCount, rejectedItems: parsed.rejected, requestId: req.id };
    }),
  );

  app.post('/ad/v1/heartbeat', { bodyLimit: HEARTBEAT_BODY_LIMIT }, async (req, reply) =>
    handle(req, reply, async (dc, body) => {
      const hb = parseHeartbeat(body, dc, now());
      // 水位讀不到時回 503,不可回空的 channels:bookmarks.json 遺失的 Agent 會把 {} 當成「後端沒有紀錄」而從世代 0 重讀
      // (需求方 2026-11-24 同意回報錯誤,取代 code review L8)。先讀水位再寫心跳:失敗時什麼都沒寫,
      // Agent 重送的 Watchdog 事件不會在 netops:ad:agent-events 重複
      const channels = await redisCall(() => deps.redis.watermarks(dc.computer));
      await redisCall(() => deps.redis.writeHeartbeat(dc.computer, hb.fields, hb.agentEvents));
      // 正式區寫入 Redis 成功後在背景轉送心跳;測試區的回應(含 directoryResync)不會回傳給 Agent
      if (deps.mirror && hb.fields.data) {
        deps.mirror.enqueue({
          kind: 'heartbeat',
          computer: dc.computer,
          count: 1,
          json: buildMirrorHeartbeatBody(dc, hb.fields.data),
        });
      }
      // 只有啟用目錄同步的 DC(directory.enabled === true)才消耗該網域的「立即同步」旗標,避免同網域未啟用 DC 吃掉旗標。
      // 心跳已寫入成功;此處若 Redis 瞬斷則記 warn 並回 false,不回 503 以免 Agent 重送重複的 Watchdog 事件(旗標保留至下次心跳)
      let directoryResync = false;
      if (hb.directoryEnabled) {
        try {
          directoryResync = await deps.redis.consumeDirectoryResync(dc.domain);
        } catch (e) {
          warn('redis:dir-resync', '讀取目錄立即同步旗標失敗(將於下次心跳重試)', {
            requestId: req.id,
            computer: dc.computer,
            domain: dc.domain,
            error: String((e as Error)?.message ?? e).slice(0, 200),
          });
        }
      }
      return {
        ok: true,
        serverTime: hb.fields.updatedAt,
        channels,
        ...(directoryResync ? { directoryResync: true } : {}),
        requestId: req.id,
      };
    }),
  );

  // AO-2b 目錄快照分段(獨立封裝 plugin:僅此路由支援 Content-Encoding: gzip 並限制解壓後大小,不影響 /logs 與 /heartbeat)
  app.register(async (dirApp) => {
    dirApp.removeContentTypeParser('application/json');
    dirApp.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: DIRECTORY_MAX_DECOMPRESSED_BYTES },
      (req, body: Buffer, done) => {
        try {
          const rawEnc = req.headers['content-encoding'];
          const enc = (Array.isArray(rawEnc) ? rawEnc.join(',') : (rawEnc ?? '')).trim().toLowerCase();
          let rawJson: Buffer;
          if (!enc || enc === 'identity') {
            rawJson = body;
          } else if (enc === 'gzip') {
            if (body.length > DIRECTORY_COMPRESSED_LIMIT) {
              throw new PayloadError(413, 'NETOPS_AD_PAYLOAD_TOO_LARGE', '壓縮內容超過大小上限');
            }
            rawJson = gunzipLimited(body, DIRECTORY_MAX_DECOMPRESSED_BYTES);
          } else {
            throw new PayloadError(415, 'NETOPS_AD_UNSUPPORTED_MEDIA_TYPE', '不支援的 Content-Encoding');
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawJson.toString('utf8'));
          } catch {
            throw new PayloadError(400, 'NETOPS_AD_BAD_REQUEST', '內容不是合法的 JSON');
          }
          done(null, parsed);
        } catch (err) {
          done(err as Error);
        }
      },
    );

    dirApp.post('/ad/v1/directory', { bodyLimit: DIRECTORY_MAX_DECOMPRESSED_BYTES }, async (req, reply) =>
      handle(req, reply, async (dc, body) => {
        const parsed = parseDirectoryPayload(body, dc, now());
        const res = await redisCall(() =>
          deps.redis.acceptDirectorySegment(dc.computer, parsed.runId, parsed.segment, parsed.json, now()),
        );
        if (parsed.strippedFields > 0) {
          warn(`dir:stripped:${dc.computer}`, 'AD 目錄上傳含白名單以外欄位(已過濾)', {
            requestId: req.id,
            computer: dc.computer,
            domain: dc.domain,
            runId: parsed.runId,
            segment: parsed.segment,
            strippedFields: parsed.strippedFields,
          });
        }
        // 日誌只記筆數與 runId,絕不印出物件內容(姓名、部門、說明、DN)
        deps.log('info', 'AD 目錄分段已接收', {
          requestId: req.id,
          computer: dc.computer,
          domain: dc.domain,
          runId: parsed.runId,
          kind: parsed.kind,
          segment: parsed.segment,
          segmentCount: parsed.segmentCount,
          objects: parsed.objectCount,
          duplicate: res.duplicate,
        });
        // 正式區寫入 Redis 成功後以白名單過濾後的資料在背景轉送(送出前會再 gzip)
        if (deps.mirror) {
          deps.mirror.enqueue({
            kind: 'directory',
            computer: dc.computer,
            count: parsed.objectCount,
            json: buildMirrorDirectoryBody(dc, parsed.message),
          });
        }
        return {
          ok: true,
          accepted: res.accepted,
          duplicate: res.duplicate,
          runId: parsed.runId,
          segment: parsed.segment,
          segmentCount: parsed.segmentCount,
          objects: parsed.objectCount,
          strippedFields: parsed.strippedFields,
          requestId: req.id,
        };
      }),
    );
  });

  // N11: 啟用轉送時於 /healthz 附帶鏡像數字統計(絕不回傳 URL、Token 或內容)
  app.get('/healthz', async () => {
    if (!deps.mirror) return { status: 'ok' };
    const s = deps.mirror.stats();
    return {
      status: 'ok',
      mirror: {
        sent: s.sent,
        failed: s.failed,
        dropped: s.dropped,
        queuedItems: s.queuedItems,
      },
    };
  });

  return app;
}
