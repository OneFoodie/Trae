export interface StallDetection {
  stalled: boolean;
  code: '' | 'error_wall' | 'loop' | 'no_progress';
  reason: string;
}

export interface StallOptions {
  loopThreshold?: number;
  errorThreshold?: number;
  noProgressThreshold?: number;
}

function clampThreshold(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

/**
 * 任务循环停滞检测（领域服务）：识别相同工具调用/结果连续重复、同一失败连续出现，
 * 以及连续多轮无进展（无文件改动、无新信息、todo 未推进）。纯状态机，不触碰 IO。
 */
export class TurnStallDetector {
  private lastRoundSignature = '';
  private repeatCount = 0;
  private lastErrorSignature = '';
  private errorRepeatCount = 0;
  private noProgressCount = 0;
  private readonly loopThreshold: number;
  private readonly errorThreshold: number;
  private readonly noProgressThreshold: number;

  constructor(opts: StallOptions = {}) {
    this.loopThreshold = clampThreshold(opts.loopThreshold, 3);
    this.errorThreshold = clampThreshold(opts.errorThreshold, 3);
    this.noProgressThreshold = clampThreshold(opts.noProgressThreshold, 4);
  }

  /**
   * 记录一轮工具执行结果。
   * @param progress 本轮是否有新进展（文件改动 / 新信息 / todo 推进）；缺省 true 保持旧调用兼容。
   */
  recordRound(roundSignature: string, errorSignature: string, progress = true): StallDetection {
    if (roundSignature === this.lastRoundSignature) this.repeatCount += 1;
    else {
      this.lastRoundSignature = roundSignature;
      this.repeatCount = 1;
    }
    if (errorSignature.length > 0 && errorSignature === this.lastErrorSignature) {
      this.errorRepeatCount += 1;
    } else if (errorSignature.length > 0) {
      this.lastErrorSignature = errorSignature;
      this.errorRepeatCount = 1;
    } else {
      this.lastErrorSignature = '';
      this.errorRepeatCount = 0;
    }
    if (progress) this.noProgressCount = 0;
    else this.noProgressCount += 1;

    if (this.errorRepeatCount >= this.errorThreshold) {
      return { stalled: true, code: 'error_wall', reason: `同一失败连续出现 ${this.errorThreshold} 次` };
    }
    if (this.repeatCount >= this.loopThreshold) {
      return { stalled: true, code: 'loop', reason: `相同工具调用与结果连续重复 ${this.loopThreshold} 次` };
    }
    if (this.noProgressCount >= this.noProgressThreshold) {
      return {
        stalled: true,
        code: 'no_progress',
        reason: `连续 ${this.noProgressThreshold} 轮没有新进展（无文件改动、无新信息、todo 未推进）`,
      };
    }
    return { stalled: false, code: '', reason: '' };
  }

  resetAfterReplan(): void {
    this.repeatCount = 0;
    this.lastRoundSignature = '';
    this.errorRepeatCount = 0;
    this.lastErrorSignature = '';
    this.noProgressCount = 0;
  }
}
