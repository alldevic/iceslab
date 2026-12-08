import { useTranslation } from 'react-i18next';
import { Box, Text } from '@mantine/core';
import type { StepLink } from '@/lib/domain/chainLinks';
import { linkRank, stepOnBackup } from '@/lib/domain/chainLinks';
import { AMBER, DIM, FAINT, MOSS, RED, SNOW } from '@/lib/ui/tokens';
import { relativeTime } from '@/lib/ui/relativeTime';

const DISPLAY = "'Inter Variable', Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

/**
 * 23.4: одной строкой, что известно о линке: состояние, выбранный, последняя
 * проба. Идёт в слот статуса строки резервных линков.
 */
export function LinkStatusText({ link }: { link: StepLink | undefined }) {
  const { t } = useTranslation();
  if (!link) return <>{t('cascadeEdit.backup.statusNone')}</>;
  const down = link.state === 'down';
  return (
    <span data-testid="link-status" data-state={link.state} style={{ color: down ? RED : MOSS }}>
      {down ? t('cascadeEdit.backup.links.down') : t('cascadeEdit.backup.links.up')}
      {link.selected ? ` · ${t('cascadeEdit.backup.links.selected')}` : ''}
      {link.lastDelayMs !== undefined ? ` · ${t('cascadeEdit.backup.links.delay', { ms: link.lastDelayMs })}` : ''}
    </span>
  );
}

/**
 * 23.4: блок линков шага: у каждого линка отправителей шага состояние, выбран
 * ли он, последняя проба и ошибки dial. Показывает то, что нода сообщила; пока
 * не сообщала, молчит (одиночная нога без резерва в списке только пока
 * недоступна, поэтому «нет строки» не значит «неисправно»).
 */
export function StepLinks({ links }: { links: StepLink[] }) {
  const { t } = useTranslation();
  if (links.length === 0) return null;
  const onBackup = stepOnBackup(links);
  return (
    <Box data-testid="step-links" style={{ paddingLeft: 38, width: '100%' }}>
      <Text style={{ fontFamily: DISPLAY, fontSize: 11, lineHeight: '15px', color: DIM }}>{t('cascadeEdit.backup.links.title')}</Text>
      {onBackup && (
        <Text data-testid="step-on-backup" style={{ fontFamily: DISPLAY, fontSize: 12, color: AMBER }}>
          {t('cascadeEdit.backup.links.onBackup')}
        </Text>
      )}
      {links.map((l) => (
        <Box
          key={`${l.nodeId}:${l.tag}`}
          data-testid={`step-link-${l.tag}`}
          style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', paddingTop: 2 }}
        >
          <Text style={{ fontFamily: DISPLAY, fontSize: 12, color: SNOW }}>
            {l.nodeName} · {l.group === undefined ? l.tag : linkRank(l.tag) === 0 ? t('cascadeEdit.backup.primary') : t('cascadeEdit.backup.rank', { n: linkRank(l.tag) })}
          </Text>
          <Text style={{ fontFamily: DISPLAY, fontSize: 11, color: FAINT }}>
            <LinkStatusText link={l} />
            {l.failedDials2m !== undefined ? ` · ${t('cascadeEdit.backup.links.dials', { n: l.failedDials2m })}` : ''}
            {l.consecutiveFails !== undefined && l.consecutiveFails > 0 ? ` · ${t('cascadeEdit.backup.links.probes', { n: l.consecutiveFails })}` : ''}
            {l.state === 'down' ? ` · ${t('cascadeEdit.backup.links.since', { when: relativeTime(l.since, t).text })}` : ''}
          </Text>
        </Box>
      ))}
    </Box>
  );
}
