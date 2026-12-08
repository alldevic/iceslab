import { useTranslation } from 'react-i18next';
import { Box, Text } from '@mantine/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { chainRefusalView, retryNodeChain } from '@/lib/domain/chainRetry';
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
    mutationFn: () => retryNodeChain(node.id, 'all'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['node', node.id] });
      void qc.invalidateQueries({ queryKey: ['nodes'] });
    },
  });
  const view = chainRefusalView(node);
  if (!view) return null;
  const reason = view.rows.map((r) => r.reason).join('; ');
  return (
    <Box style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%' }}>
      <Text style={{ fontFamily: DISPLAY, fontSize: 12, lineHeight: '17px', color: AMBER, flex: 1, minWidth: 0 }}>
        {view.canRetry ? t('chain.refusedRetry', { reason }) : t('chain.refusedManual', { reason })}
        {retry.isError && <span style={{ color: RED }}> {apiErrorMessage(retry.error)}</span>}
        {retry.isSuccess && ` ${t('chain.retrySent')}`}
      </Text>
      {view.canRetry && (
        <PlainButton strong height={30} disabled={retry.isPending} onClick={() => retry.mutate()}>
          {t('chain.retryButton')}
        </PlainButton>
      )}
    </Box>
  );
}
