/**
 * KFG_TASKS – a levezető Worker (külön cron, külön CPU-keret).
 *
 * Miért külön Worker? A collector perc-tickjei a collect feladattal együtt
 8-12 ms CPU-t foglalnak; ha ugyanabban az invocationben fut az órai
 * levezetés is, a 10 ms-os free-tier limit néha középen elvágja (lásd:
 * feldolgozott line_hour, bentmaradt digest-sorok). A külön Worker minden
 * feladatnak saját 10 ms-es keretet ad. Cron: 1 trigger/worker, az
 * account-os 5-ös limiten belül.
 */

import type { Env } from './env';
import { minuteKeyOf, runCron } from './multiplexer';

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    console.log(`[kfg-tasks] tick ${minuteKeyOf(new Date())}`);
    try {
      await runCron(env, false); // collect NÉLKÜL – csak rollups/probe/digest
    } catch (e) {
      console.error('[kfg-tasks] runCron kimentő hiba:', e);
    }
  },
};
