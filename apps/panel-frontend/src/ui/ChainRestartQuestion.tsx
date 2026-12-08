import { useTranslation } from 'react-i18next';
import { Stack, Text } from '@mantine/core';
import type { ChainRestartRefusal } from '@/lib/domain/cascades';

/**
 * 25.3: what a save does to the chains it touches, node by node: restarted (a few seconds of dropped
 * connections, and a bad config keeps them down until the agent gives it up) or stopped (for good). The
 * 409 CHAIN_RESTART_REQUIRED of a cascade save and of a settings save ask the same question.
 */
export function ChainRestartQuestion({ asked }: { asked: ChainRestartRefusal }) {
  const { t } = useTranslation();
  const names = (action: 'restart' | 'stop', rollback?: boolean) =>
    asked.nodes
      .filter((n) => n.action === action && (rollback === undefined || (n.rollback !== false) === rollback))
      .map((n) => (n.moved ? `${n.name} (${t('cascadeEdit.chainRestartMoved')})` : n.name))
      .join(', ');
  // 26.3: обещание отката только тем узлам, чей агент его умеет.
  const restart = names('restart', true);
  const restartStay = names('restart', false);
  const stop = names('stop');
  return (
    <Stack gap="xs">
      {restart !== '' && (
        <Text size="sm">{t('cascadeEdit.chainRestartBodyRestart', { nodes: restart, seconds: asked.seconds, window: asked.rollbackSeconds })}</Text>
      )}
      {restartStay !== '' && <Text size="sm">{t('cascadeEdit.chainRestartBodyRestartNoRollback', { nodes: restartStay, seconds: asked.seconds })}</Text>}
      {stop !== '' && <Text size="sm">{t('cascadeEdit.chainRestartBodyStop', { nodes: stop })}</Text>}
    </Stack>
  );
}
