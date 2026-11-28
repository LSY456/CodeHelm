import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventTrajectory } from '../../shared/protocol';
import { TrajectoryStore, redactSecrets } from './trajectoryStore';

function rec(step: number, detail?: string): EventTrajectory {
  return {
    sessionId: 's1',
    step,
    kind: 'system',
    detail: detail ?? `detail-${step}`,
    ts: Date.now(),
  };
}

const bases: string[] = [];
function mkBase(): string {
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-traj-'));
  bases.push(b);
  return b;
}

afterAll(() => {
  for (const b of bases) {
    try {
      fs.rmSync(b, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('TrajectoryStore', () => {
  it('append 后 read 可回读（保持顺序，read 内部 flush）', () => {
    const store = new TrajectoryStore(mkBase());
    store.append('s1', rec(1));
    store.append('s1', rec(2));
    const out = store.read('s1');
    expect(out.map((r) => r.step)).toEqual([1, 2]);
    expect(out[0].detail).toBe('detail-1');
  });

  it('read 不存在的会话返回空数组', () => {
    expect(new TrajectoryStore(mkBase()).read('nope')).toEqual([]);
  });

  it('命中上限时归档旧文件（轮转，flush 之间触发）', () => {
    const base = mkBase();
    const small = new TrajectoryStore(base, 1);
    small.append('s2', rec(1));
    small.flush(); // 第 1 条落盘
    small.append('s2', rec(2));
    small.flush(); // 文件已达上限 -> 轮转 -> 第 2 条落盘
    expect(small.read('s2').map((r) => r.step)).toEqual([2]);
    expect(fs.readdirSync(base).length).toBeGreaterThanOrEqual(2); // 主文件 + 归档文件
  });

  it('close 后 flush 落盘且幂等', () => {
    const base = mkBase();
    const store = new TrajectoryStore(base);
    store.append('s3', rec(1));
    store.close();
    store.close(); // 幂等，不抛错
    const raw = fs.readFileSync(path.join(base, 's3.jsonl'), 'utf8');
    expect(raw).toContain('detail-1');
  });

  it('敏感信息脱敏后再落盘', () => {
    const base = mkBase();
    const store = new TrajectoryStore(base);
    store.append('s4', rec(1, 'token=sk-ABCDEFGHIJKLMNOPQRST12345678 password=secret123'));
    store.flush();
    const raw = fs.readFileSync(path.join(base, 's4.jsonl'), 'utf8');
    expect(raw).not.toContain('sk-ABCDEFGHIJKLMNOPQRST12345678');
    expect(raw).not.toContain('secret123');
    expect(raw).toContain('[REDACTED]');
  });
});

describe('redactSecrets', () => {
  it('替换常见密钥形态', () => {
    expect(redactSecrets('Authorization: Bearer abcdefghijklmno')).toContain('[REDACTED]');
    expect(redactSecrets('x=sk-abcdefghijklmnop1234')).toContain('sk-[REDACTED]');
    expect(redactSecrets('api_key=1234567890')).toContain('[REDACTED]');
  });

  it('非敏感文本原样返回', () => {
    expect(redactSecrets('普通日志：npm run build 完成')).toBe('普通日志：npm run build 完成');
  });
});

/**
 * 覆盖面：现代凭据格式。
 *
 * 旧规则集只认 OpenAI `sk-`、GitHub 传统 Token、AWS AKIA、Slack、Bearer 与「键=值」形态，
 * 于是 Google API Key、GitHub fine-grained PAT、PEM 私钥会整段原样落进
 * `.codehelm/trajectory/*.jsonl` —— 而轨迹是明文审计日志，落进去就等于泄了。
 *
 * 这里既钉「认得出来」，也钉「不误伤」：脱敏一旦开始给正常输出打码，审计价值就没了。
 */
describe('redactSecrets：现代凭据格式', () => {
  // 私钥正文用一段固定 base64，各用例共用，避免每处各写一份真实感很强的假密钥
  const PEM_BODY = 'MIIEowIBAAKCAQEA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6';

  it('Google API Key（AIza + 35 位）整串脱敏，命令其余部分保留', () => {
    // 故意不带 `key=` / `api_key=` 这类标签：带了就会被「键=值」规则顺手兜住，
    // 这条用例就锁不住 Google 专用规则了。命令输出里裸奔的密钥才是真实形状。
    const key = 'AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q';
    const out = redactSecrets(`curl 返回：${key} (HTTP 200)`);
    expect(out).not.toContain(key);
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('curl 返回：');
    expect(out).toContain('(HTTP 200)');
  });

  it('GitHub fine-grained PAT（github_pat_）整串脱敏', () => {
    const pat = 'github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL';
    const out = redactSecrets(`git push 时暴露：${pat}`);
    expect(out).not.toContain(pat);
    expect(out).toContain('[REDACTED]');
  });

  it('GitLab PAT（glpat-）与 Anthropic 密钥（sk-ant-）都认得', () => {
    const gitlab = 'glpat-AbCdEfGhIjKlMnOpQrSt';
    const anthropic = 'sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const out = redactSecrets(`打印配置：${gitlab} 与 ${anthropic}`);
    expect(out).not.toContain(gitlab);
    expect(out).not.toContain(anthropic);
  });

  it('Stripe 密钥用下划线分隔，不能指望 sk- 那条规则兜底', () => {
    // 这条是真实缺口：`sk_live_…` 与 `sk-…` 只差一个分隔符，旧规则一条都不命中
    const key = 'sk_live_AbCdEfGhIjKlMnOp1234';
    const out = redactSecrets(`stripe-cli 输出：${key}`);
    expect(out).not.toContain(key);
    expect(out).toContain('[REDACTED]');
  });

  it('完整 PEM 私钥整块脱敏，块外的文本原样保留', () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`;
    const out = redactSecrets(`部署前检查：\n${pem}\n后续普通输出：done`);
    expect(out).not.toContain(PEM_BODY);
    expect(out).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(out).toContain('[REDACTED PRIVATE KEY]');
    expect(out).toContain('部署前检查：');
    expect(out).toContain('后续普通输出：done');
  });

  it('被截断的 PEM（END 行丢了）也脱敏，且不吃掉后面的输出', () => {
    // 工具输出撞到长度上限时就是这个形态：BEGIN 与正文还在，END 被切掉
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${PEM_BODY}\n${PEM_BODY}`;
    const out = redactSecrets(`输出（被截断）：\n${pem}\n时间戳：1700000000000`);
    expect(out).not.toContain(PEM_BODY);
    expect(out).toContain('[REDACTED PRIVATE KEY]');
    expect(out).toContain('时间戳：1700000000000');
  });

  it('形状不符的普通文本原样返回（哈希、构建 ID、前缀提及都不该被打码）', () => {
    const text = [
      'AIza 只是前缀，后面不足 35 位不算密钥',
      'github_pat_ 是文档里提到的前缀',
      '唯一 ID：9f8e7d6c5b4a39281706f5e4d3c2b1a0',
      'sha256:1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b',
    ].join('\n');
    expect(redactSecrets(text)).toBe(text);
  });

  it('经 append 落盘的通路上同样脱敏（jsonl 里看不到私钥正文）', () => {
    const base = mkBase();
    const store = new TrajectoryStore(base);
    store.append(
      's5',
      rec(1, `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`),
    );
    store.flush();
    const raw = fs.readFileSync(path.join(base, 's5.jsonl'), 'utf8');
    expect(raw).not.toContain(PEM_BODY);
    expect(raw).toContain('[REDACTED PRIVATE KEY]');
  });
});

/**
 * 覆盖面：引号包裹的凭据值。
 *
 * 旧规则的取值部分是 `[^\s'"]+`，遇到第一个空格就收尾，于是
 * `password="my pass word 123"` 只会被脱成 `password="[REDACTED] pass word 123"` ——
 * 后半截明文照样落进 `.codehelm/trajectory/*.jsonl`。这里钉住四种形状：成对引号、
 * 引号值后面还跟着参数、被截断的未闭合引号，以及 JSON 的「带引号键名」。
 * 末一条钉「不误伤」：脱敏一旦咬到正常日志，审计价值就没了。
 */
describe('redactSecrets：引号包裹的值', () => {
  it('双引号内的空格不再截断脱敏', () => {
    const out = redactSecrets('password="my pass word 123"');
    expect(out).toBe('password=[REDACTED]');
    expect(out).not.toContain('pass word');
  });

  it('单引号同款处理', () => {
    const out = redactSecrets("secret: 'super secret key'");
    expect(out).toBe('secret: [REDACTED]');
    expect(out).not.toContain('secret key');
  });

  it('引号值之后的参数原样保留', () => {
    expect(redactSecrets('--password="my pass" --verbose')).toBe('--password=[REDACTED] --verbose');
  });

  it('未闭合引号（输出被截断）也整段脱敏，且不跨行吞掉后续日志', () => {
    // 钉整串而不只是 not.toContain：旧规则会脱成 `password="[REDACTED] def`，
    // 「不含 abc def」这种断言照样过，测不出半截泄漏。
    const out = redactSecrets('mysql 报错：password="abc def\n时间戳：1700000000000');
    expect(out).toBe('mysql 报错：password=[REDACTED]\n时间戳：1700000000000');
  });

  it('api_key 与 token 规则同样支持引号值', () => {
    expect(redactSecrets('api_key="a b c"')).toBe('api_key=[REDACTED]');
    expect(redactSecrets("token='x y z'")).toBe('token=[REDACTED]');
  });

  it('JSON 形态的「带引号键名」也能命中', () => {
    expect(redactSecrets('{"password": "my pass"}')).toBe('{"password": [REDACTED]}');
    expect(redactSecrets('{"token": "abc def"}')).toBe('{"token": [REDACTED]}');
  });

  it('不含分隔符的普通文本不被误伤（token 计数、密码提示语）', () => {
    const text = 'tokens: 15，password 是必填项';
    expect(redactSecrets(text)).toBe(text);
  });
});

/**
 * P2-8：结构化字段也要脱敏，且不能破坏历史记录的可读性。
 *
 * 旧实现只对 `detail` 调 redactSecrets —— 每加一个字段就多一条未经脱敏的明文通道。
 * 因此这里**在非 detail 字段里塞密钥**，而不是只测 detail：只测 detail 的话，
 * 将来加字段仍然会漏，而漏掉的后果是把凭据写进审计日志。
 */
describe('轨迹结构化字段（P2-8）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codehelm-traj-meta-'));
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  /** 落盘 -> 回读 -> 清掉该会话文件（各用例互不干扰）。 */
  function roundTrip(record: EventTrajectory): EventTrajectory {
    const store = new TrajectoryStore(base, 10 * 1024 * 1024, 60 * 60 * 1000);
    store.append(record.sessionId, record);
    const out = store.read(record.sessionId);
    store.close(); // 清掉自动落盘定时器，避免测试进程被挂住
    fs.rmSync(path.join(base, `${record.sessionId}.jsonl`), { force: true });
    return out[out.length - 1];
  }

  const SECRET_TAIL = 'abcdefghijklmnop1234';

  it('结构化字段原样落盘（tool / ok / durationMs / errorKind / tokens 不被丢弃）', () => {
    const last = roundTrip({
      sessionId: 'meta-keep',
      step: 1,
      kind: 'tool',
      detail: 'read_file 完成',
      ts: 1700000000000,
      tool: 'read_file',
      ok: false,
      durationMs: 123,
      errorKind: 'exec-failed',
      tokens: { prompt: 10, completion: 5, total: 15, estimated: true },
    });
    expect(last.tool).toBe('read_file');
    expect(last.ok).toBe(false);
    expect(last.durationMs).toBe(123);
    expect(last.errorKind).toBe('exec-failed');
    expect(last.tokens).toEqual({ prompt: 10, completion: 5, total: 15, estimated: true });
  });

  it('非 detail 的字符串字段同样脱敏（新字段不是明文的旁路）', () => {
    const last = roundTrip({
      sessionId: 'meta-redact',
      step: 2,
      kind: 'tool',
      detail: '普通输出，无需脱敏',
      ts: 1700000000000,
      tool: `token=sk-${SECRET_TAIL}`,
    });
    expect(last.detail).toBe('普通输出，无需脱敏');
    expect(last.tool).toContain('[REDACTED]');
    expect(JSON.stringify(last)).not.toContain(SECRET_TAIL);
  });

  it('结构化字段里的密钥也不会漏（detail 干净时同样要脱敏）', () => {
    const last = roundTrip({
      sessionId: 'meta-redact-detail',
      step: 3,
      kind: 'approval',
      detail: `git push 使用 Bearer ${SECRET_TAIL}`,
      ts: 1700000000000,
      tool: 'bash_execute',
      ok: true,
    });
    expect(JSON.stringify(last)).not.toContain(SECRET_TAIL);
    expect(last.detail).toContain('[REDACTED]');
  });

  it('旧记录（无任何结构化字段）仍可原样回读 —— 加字段不破坏历史数据', () => {
    const last = roundTrip({
      sessionId: 'meta-legacy',
      step: 4,
      kind: 'system',
      detail: 'session 开始',
      ts: 1700000000000,
    });
    expect(last).toEqual({
      sessionId: 'meta-legacy',
      step: 4,
      kind: 'system',
      detail: 'session 开始',
      ts: 1700000000000,
    });
  });
});
