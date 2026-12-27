import type {
  ActionResultMessage,
  DownloadActionStatus,
  DownloadIntent,
} from '../shared/types';
import type { SharePageAdapter } from '../content/share-adapter';

export interface OfficialActionResult {
  intentId: string;
  entryKey: string;
  status: DownloadActionStatus;
  officialFeedback: string;
  timestamp: string;
}

export class OfficialActionExecutor {
  private readonly adapter: SharePageAdapter;
  private readonly activeLocks = new Set<string>();
  private readonly cancelledIntents = new Set<string>();
  private readonly lastTriggerTime = new Map<string, number>();
  private readonly debounceMs: number;

  constructor(adapter: SharePageAdapter, debounceMs = 1000) {
    this.adapter = adapter;
    this.debounceMs = debounceMs;
  }

  public cancelIntent(intentId: string): void {
    this.cancelledIntents.add(intentId);
  }

  public async executeSingle(intent: DownloadIntent): Promise<ActionResultMessage> {
    const lockKey = `${intent.shareKey}:${intent.epoch}:${intent.entryKey}`;
    const nowMs = Date.now();
    const lastMs = this.lastTriggerTime.get(lockKey) ?? 0;

    if (this.activeLocks.has(lockKey) || nowMs - lastMs < this.debounceMs) {
      return this.makeResult(
        intent,
        'PENDING',
        '该文件已有进行中的下载请求，已去重忽略重复点击。',
      );
    }

    if (this.cancelledIntents.has(intent.intentId)) {
      this.cancelledIntents.delete(intent.intentId);
      return this.makeResult(intent, 'UNAVAILABLE', '下载意图已在提交前取消。');
    }

    this.activeLocks.add(lockKey);
    this.lastTriggerTime.set(lockKey, nowMs);

    try {
      const parentPath = intent.targetPathSegments.slice(0, -1);
      const navigated = await this.adapter.navigateToPath(parentPath);
      if (!navigated) {
        return this.makeResult(
          intent,
          'UNAVAILABLE',
          '无法重新定位到目标文件所在目录，未触发任何操作。',
        );
      }

      if (this.cancelledIntents.has(intent.intentId)) {
        this.cancelledIntents.delete(intent.intentId);
        return this.makeResult(intent, 'UNAVAILABLE', '下载意图已在提交前取消。');
      }

      const found = await this.adapter.findRowWithScroll({
        shareKey: intent.shareKey,
        pathSegments: intent.targetPathSegments,
        name: intent.targetName,
        kind: intent.targetKind,
        publicId: intent.targetPublicId,
      });

      if (found.status === 'AMBIGUOUS') {
        return this.makeResult(
          intent,
          'UNAVAILABLE',
          '当前目录中存在同名且无法唯一区分的条目，为防止误选已拒绝执行。',
        );
      }

      if (found.status === 'NOT_FOUND') {
        return this.makeResult(
          intent,
          'UNAVAILABLE',
          '在当前页面未找到该文件，可能已被移除或不在当前视图。',
        );
      }

      const cap = this.adapter.detectRowCapability(found.row);

      if (cap.capability === 'NEEDS_CLIENT') {
        if (cap.downloadButton) {
          this.adapter.highlightElement(cap.downloadButton, '在客户端继续');
        }
        return this.makeResult(
          intent,
          'NEEDS_CLIENT',
          '官网提示需通过夸克客户端下载，已在页面高亮对应入口。',
        );
      }

      if (cap.capability === 'NEEDS_USER') {
        const targetEl = cap.downloadButton ?? found.row;
        this.adapter.highlightElement(targetEl, '去页面确认');
        return this.makeResult(
          intent,
          'NEEDS_USER',
          '官网需要用户亲自点击确认，已在页面定位并高亮下载按钮。',
        );
      }

      if (cap.capability === 'SAVE_ONLY') {
        return this.makeResult(
          intent,
          'UNAVAILABLE',
          '官网当前仅提供“保存到网盘（转存）”，扩展不会自动转存替代下载。',
        );
      }

      if (cap.capability !== 'READY' || !cap.downloadButton) {
        return this.makeResult(
          intent,
          'UNAVAILABLE',
          '未识别到可用的官方下载入口，未执行任何点击。',
        );
      }

      // If Quark uses row checkbox + global download button, isolate selection to this row first
      if (cap.usesGlobalDownload && cap.checkbox) {
        this.adapter.uncheckAllRows();
        const isChecked =
          cap.checkbox instanceof HTMLInputElement
            ? cap.checkbox.checked
            : cap.checkbox.getAttribute('aria-checked') === 'true' ||
              cap.checkbox.classList.contains('ant-checkbox-checked');
        if (!isChecked) {
          cap.checkbox.click();
        }
        await new Promise((r) => setTimeout(r, 60));
      }

      // Click official download button once
      cap.downloadButton.click();

      // Observe immediate DOM feedback attribute or post-click client/login modal
      await new Promise((r) => setTimeout(r, 300));
      const feedbackAttr = cap.downloadButton.getAttribute('data-action-feedback');
      if (feedbackAttr === 'needs_user') {
        this.adapter.highlightElement(cap.downloadButton, '去页面确认');
        return this.makeResult(
          intent,
          'NEEDS_USER',
          '官网未接受扩展转发点击，请直接在已高亮按钮处点击确认。',
        );
      }
      if (feedbackAttr === 'needs_client') {
        return this.makeResult(
          intent,
          'NEEDS_CLIENT',
          '官网已要求使用网盘客户端继续传输。',
        );
      }
      if (feedbackAttr === 'unknown') {
        return this.makeResult(
          intent,
          'UNKNOWN',
          '已点击但官网反馈不明确，请核对浏览器下载或客户端传输记录，切勿盲目重试。',
        );
      }

      const postPrompt = this.adapter.detectPostClickPrompt?.();
      if (postPrompt === 'NEEDS_CLIENT') {
        return this.makeResult(
          intent,
          'NEEDS_CLIENT',
          '官网提示下载内容超限或需客户端，请在页面弹窗中选择“使用客户端下载”。',
        );
      }
      if (postPrompt === 'NEEDS_USER') {
        return this.makeResult(
          intent,
          'NEEDS_USER',
          '官网弹出登录或安全验证窗口，请在页面完成操作后重试。',
        );
      }

      return this.makeResult(
        intent,
        'SUBMITTED',
        '已提交官方下载请求，请查看浏览器下载栏或客户端传输记录。',
      );
    } finally {
      this.activeLocks.delete(lockKey);
    }
  }

  /**
   * Optional same-directory batch official UI action:
   * Only runs when all intents belong to the exact same directory and the page exposes
   * official row checkboxes + a batch download button. Never submits cross-directory implicitly.
   */
  public async executeSameDirectoryBatch(
    dirPath: string[],
    intents: DownloadIntent[],
  ): Promise<ActionResultMessage[]> {
    const results: ActionResultMessage[] = [];
    if (intents.length === 0) return results;

    const navigated = await this.adapter.navigateToPath(dirPath);
    if (!navigated) {
      return intents.map((i) =>
        this.makeResult(i, 'UNAVAILABLE', '无法定位到目标目录，批量操作未执行。'),
      );
    }

    const batchBtn = this.adapter.getBatchDownloadButton();
    if (!batchBtn) {
      return intents.map((i) =>
        this.makeResult(i, 'NEEDS_USER', '官网当前未提供可用的多选下载按钮，请逐个下载或在页面确认。'),
      );
    }

    this.adapter.uncheckAllRows();
    const selectedIntents: DownloadIntent[] = [];

    for (const intent of intents) {
      const found = await this.adapter.findRowWithScroll({
        shareKey: intent.shareKey,
        pathSegments: intent.targetPathSegments,
        name: intent.targetName,
        kind: intent.targetKind,
        publicId: intent.targetPublicId,
      });

      if (found.status !== 'FOUND') {
        results.push(
          this.makeResult(
            intent,
            'UNAVAILABLE',
            found.status === 'AMBIGUOUS' ? '目录内身份歧义，已跳过。' : '未在当前目录找到该条目。',
          ),
        );
        continue;
      }

      const cap = this.adapter.detectRowCapability(found.row);
      if (!cap.checkbox) {
        results.push(
          this.makeResult(intent, 'NEEDS_USER', '该行不支持勾选，需单独处理。'),
        );
        continue;
      }

      const isChecked =
        cap.checkbox instanceof HTMLInputElement
          ? cap.checkbox.checked
          : cap.checkbox.getAttribute('aria-checked') === 'true' ||
            cap.checkbox.classList.contains('ant-checkbox-checked');
      if (!isChecked) {
        cap.checkbox.click();
      }
      selectedIntents.push(intent);
    }

    if (selectedIntents.length > 0) {
      batchBtn.click();
      await new Promise((r) => setTimeout(r, 120));
      for (const intent of selectedIntents) {
        results.push(
          this.makeResult(
            intent,
            'SUBMITTED',
            '已通过官网同目录多选提交下载，请查看浏览器下载或客户端传输记录。',
          ),
        );
      }
    }

    return results;
  }

  private makeResult(
    intent: DownloadIntent,
    status: DownloadActionStatus,
    officialFeedback: string,
  ): ActionResultMessage {
    return {
      type: 'ACTION_RESULT',
      runId: intent.runId,
      tabId: intent.tabId,
      shareKey: intent.shareKey,
      epoch: intent.epoch,
      intentId: intent.intentId,
      entryKey: intent.entryKey,
      status,
      officialFeedback,
      timestamp: new Date().toISOString(),
    };
  }
}
