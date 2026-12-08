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
  const names = (action: 'restart' | 'stop') =>
    asked.nodes
      .filter((n) => n.action === action)
      .map((n) => (n.moved ? `${n.name} (${t('cascadeEdit.chainRestartMoved')})` : n.name))
      .join(', ');
  const restart = names('restart');
  const stop = names('stop');
  return (
    <Stack gap="xs">
      {restart !== '' && (
        <Text size="sm">{t('cascadeEdit.chainRestartBodyRestart', { nodes: restart, seconds: asked.seconds, window: asked.rollbackSeconds })}</Text>
      )}
      {stop !== '' && <Text size="sm">{t('cascadeEdit.chainRestartBodyStop', { nodes: stop })}</Text>}
    </Stack>
  );
}
