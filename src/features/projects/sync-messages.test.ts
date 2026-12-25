import { describe, expect, it } from 'vitest';
import { describeSyncProblem, humanizeSyncPath } from './sync-messages';

describe('humanizeSyncPath', () => {
  it('turns internal hash and uuid sync paths into readable labels', () => {
    expect(
      humanizeSyncPath(
        '.scientify/translations/0d34e3376f0b76ff5f9f99a8abc9a57dd4258a371f4f2f31b1796b7bf1100c2b.pdf',
      ),
    ).toBe('译文文件');
    expect(humanizeSyncPath('note-09cbc13d-1aa3-47d0-8ba3-37f8d0d1f96a.json')).toBe('项目笔记');
    expect(humanizeSyncPath('docs/12345678-1234-1234-1234-1234567890ab.json')).toBe('项目文档');
    expect(humanizeSyncPath('papers/Pro2Bench.pdf')).toBe('Pro2Bench.pdf');
  });
});

describe('describeSyncProblem', () => {
  it('presents transient OSS transfer errors as calm resume notices without raw hashes or HTTP codes', () => {
    const problem = describeSyncProblem(
      '.scientify/translations/0d34e3376f0b76ff5f9f99a8abc9a57dd4258a371f4f2f31b1796b7bf1100c2b.pdf: OSS 上传失败（HTTP 403 Forbidden）。',
    );
    expect(problem.kind).toBe('transfer');
    expect(problem.statusLabel).toBe('文件待续传');
    expect(problem.notificationTitle('Proactive')).toBe('「Proactive」部分文件待续传');
    expect(problem.detail).toBe('译文文件正在等待继续传输，网络恢复后会自动完成。');
    expect(problem.detail).not.toContain('403');
    expect(problem.detail).not.toContain('.scientify');
  });

  it('handles structured OSS upload/download errors as transient transfers', () => {
    const problem = describeSyncProblem(
      'note-09cbc13d-1aa3-47d0-8ba3-37f8d0d1f96a.json：CAPSIO_ERR:{"code":"sync.oss_upload_status","params":{"status":"403 Forbidden"}}',
    );
    expect(problem.kind).toBe('transfer');
    expect(problem.detail).toBe('项目笔记正在等待继续传输，网络恢复后会自动完成。');
  });

  it('keeps actionable symlink, size-limit, and auth issues clearly marked as action required', () => {
    const symlink = describeSyncProblem('文件路径不能包含符号链接或目录联接。');
    expect(symlink.kind).toBe('action');
    expect(symlink.statusLabel).toBe('需要处理');
    expect(symlink.notificationTitle('图神经网络')).toBe('「图神经网络」同步需要处理');

    const tooLarge = describeSyncProblem('papers/dataset.pdf：协作文件超过 200 MiB 限制。');
    expect(tooLarge.kind).toBe('action');
    expect(tooLarge.detail).toBe('dataset.pdf超过 200 MB 上限，已跳过同步。');

    const auth = describeSyncProblem(
      'CAPSIO_ERR:{"code":"auth.session_ended","message":"登录已失效，请重新登录。"}',
    );
    expect(auth.kind).toBe('action');
    expect(auth.statusLabel).toBe('需要登录');
    expect(auth.notificationTitle('Proactive')).toBe('「Proactive」需要重新登录');
  });
});
