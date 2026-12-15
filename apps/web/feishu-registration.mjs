export function createFeishuRegistration({ rpc, ownerStamp, emit }) {
  let active;
  const current = owner => {
    const next = ownerStamp();
    return owner.dataOwnerId && owner.dataOwnerId === next.dataOwnerId && owner.ownerGeneration === next.ownerGeneration;
  };

  async function request(owner, action, fields = {}) {
    if (!current(owner)) throw new Error('OWNER_CHANGED');
    const result = await rpc('/feishu/registration', { ...owner, action, ...fields });
    if (!current(owner)) throw new Error('OWNER_CHANGED');
    return result;
  }

  function reset() {
    clearTimeout(active?.timer);
    active = undefined;
  }

  function schedule(run, retryMs) {
    const remaining = run.deadline - Date.now();
    run.timer = setTimeout(async () => {
      if (active !== run) return;
      let result;
      try {
        result = Date.now() >= run.deadline ? { status: 'expired', runId: run.runId }
          : await request(run.owner, 'poll', { runId: run.runId });
      } catch {
        result = { status: 'error', runId: run.runId };
      }
      if (active !== run || !current(run.owner)) return;
      if (result.status === 'pending') return schedule(run, result.retryMs);
      reset();
      emit('feishuBot.onRegistrationStatus', result);
    }, Math.min(remaining, Math.max(250, retryMs)));
  }

  async function begin([service]) {
    reset();
    const run = { owner: ownerStamp() };
    active = run;
    try {
      const result = await request(run.owner, 'begin', { service });
      if (active !== run) return { ok: false, error: 'CANCELLED', runId: result.runId };
      const url = new URL(result.verificationUrl);
      const expected = service === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
      if (!result.ok || !Number.isSafeInteger(result.runId) || !result.userCode || !(result.expiresIn > 0)
        || url.origin !== expected || url.username || url.password || url.pathname !== '/page/cli'
        || url.searchParams.get('user_code') !== result.userCode) throw new Error('INVALID_REGISTRATION');
      run.runId = result.runId;
      run.url = result.verificationUrl;
      run.deadline = Date.now() + result.expiresIn * 1000;
      schedule(run, result.retryMs);
      return result;
    } catch {
      if (active === run) reset();
      return { ok: false };
    }
  }

  async function cancel([runId]) {
    if (!active || active.runId !== runId || !Number.isSafeInteger(runId)) return;
    const { owner } = active;
    reset();
    await request(owner, 'cancel', { runId });
  }

  return {
    state: () => request(ownerStamp(), 'state'),
    begin, cancel, reset,
    canOpen: url => Boolean(active?.url && active.url === url && current(active.owner) && Date.now() < active.deadline),
  };
}
