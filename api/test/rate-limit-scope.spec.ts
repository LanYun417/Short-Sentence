/**
 * 限流档位：客户端登录/验证码必须有独立阈值，不能回落到默认全局限流。
 */
import { describe, expect, it } from 'vitest';
import { resolveScopeLimit } from '../src/common/http/rate-limit.middleware.js';

describe('resolveScopeLimit', () => {
  it('客户端密码登录/验证码登录/微信登录共用一个登录档', () => {
    for (const path of ['/api/client/auth/login', '/api/client/auth/code-login', '/api/client/auth/wechat']) {
      expect(resolveScopeLimit(path)?.ipMax).toBe(15);
    }
  });

  it('发送邮箱验证码比登录更严', () => {
    expect(resolveScopeLimit('/api/client/auth/email-code')).toEqual(expect.objectContaining({ ipMax: 5, userMax: 5 }));
  });

  it('注册与刷新令牌保持原有档位', () => {
    expect(resolveScopeLimit('/api/client/auth/register')?.ipMax).toBe(10);
    expect(resolveScopeLimit('/api/client/auth/refresh')?.ipMax).toBe(60);
  });

  it('未命中敏感接口时没有专门档位，走默认全局限流', () => {
    expect(resolveScopeLimit('/api/client/questions/next')).toBeUndefined();
  });
});
