import { useTranslation } from 'react-i18next';
import { Box, Stack, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { refusedChainRestart } from '@/lib/domain/cascades';
import { chainRefusalView, retryNodeChain } from '@/lib/domain/chainRetry';
import { ChainRestartQuestion } from '@/ui/ChainRestartQuestion';
import type { Node } from '@/lib/domain/nodes';
import { PlainButton } from '@/contours/nodes/components/NodeEdit/PlainButton';
import { apiErrorMessage } from '@/lib/net/client';
import { AMBER, DISPLAY, RED } from '@/contours/nodes/lib/colors';

/**
 * 26.3: под строкой состояния цепи: агент не пробует отвергнутый конфиг цепочки снова, и что с этим делать.
 * С признаком `chain-retry` есть кнопка (агент снимает отказ, панель сразу шлёт конфиг); без него только
 * подсказка про ручное удаление `chain.refused` на ноде.
 */
export function ChainRefusedHint({ node }: { node: Pick<Node, 'id' | 'chainStatus'> & Partial<Pick<Node, 'agentFeatures' | 'status'>> }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const retry = useMutation({
    mutationFn: (confirmed?: boolean) => retryNodeChain(node.id, 'all', confirmed === true),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['node', node.id] });
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
    // 27.2: the retry restarts this node's chain, so the panel asks first (409 with the forecast), as a cascade save does.
    onError: (err) => {
      const asked = refusedChainRestart(err);
      if (!asked) return;
      // 28.2: the sent block is the running one: no restart, so no warning about the cascades through the node and no red.
      const restarts = asked.nodes.some((n) => n.action !== 'none');
      modals.openConfirmModal({
        title: t('chain.retryTitle'),
        children: (
          <Stack gap="xs">
            <ChainRestartQuestion asked={asked} />
            {restarts && <Text size="sm">{t('chain.retryOthers')}</Text>}
          </Stack>
        ),
        labels: { confirm: restarts ? t('chain.retryConfirm') : t('chain.retryConfirmNone'), cancel: t('common.cancel') },
        confirmProps: restarts ? { color: 'red' } : {},
        onConfirm: () => retry.mutate(true),
      });
    },
  });
  const view = chainRefusalView(node);
  if (!view) return null;
  const reason = view.rows.map((r) => r.reason).join('; ');
  return (
    <Box style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%' }}>
      <Text style={{ fontFamily: DISPLAY, fontSize: 12, lineHeight: '17px', color: AMBER, flex: 1, minWidth: 0 }}>
        {view.canRetry ? t('chain.refusedRetry', { reason }) : t('chain.refusedManual', { reason })}
        {retry.isError && !refusedChainRestart(retry.error) && <span style={{ color: RED }}> {apiErrorMessage(retry.error)}</span>}
        {retry.isSuccess && ` ${t('chain.retrySent')}`}
      </Text>
      {view.canRetry && (
        <PlainButton strong height={30} disabled={retry.isPending} onClick={() => retry.mutate(false)}>
          {t('chain.retryButton')}
        </PlainButton>
      )}
    </Box>
  );
}
