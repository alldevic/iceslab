import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Box, Switch, Text, TextInput } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiErrorMessage } from '@/lib/net/client';
import { geoSetRefusal, patchGeoSetAutoRollout, type GeoSet } from '@/lib/domain/geoSets';
import { getSettings } from '@/lib/domain/settings';
import { GhostButton } from '@/contours/traffic/components/GeoFields';
import { windowDraft } from '@/contours/traffic/lib/geoAutoRollout';
import { DIM, DISPLAY, FAINT, MIST, MONO } from '@/contours/traffic/lib/colors';

/**
 * 22.4: the set's automatic rollout, a switch and the window it works in. The
 * clock is the panel's (Settings), shown beside the field.
 */
export function GeoAutoRollout({ set }: { set: GeoSet }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settingsQuery = useQuery({ queryKey: ['settings', 'all'], queryFn: getSettings });
  const tz = settingsQuery.data?.panelTimezone ?? 'UTC';
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? set.autoRolloutWindow ?? '';
  const draft = windowDraft(shown);
  const dirty = draft.ok && draft.value !== set.autoRolloutWindow;

  const save = useMutation({
    mutationFn: (body: { autoRollout?: boolean; autoRolloutWindow?: string | null }) => patchGeoSetAutoRollout(set.id, body),
    onSuccess: () => {
      setText(null);
      qc.invalidateQueries({ queryKey: ['geo-sets'] });
    },
    onError: (err) => {
      const r = geoSetRefusal(err);
      notifications.show({ color: 'red', title: t('geoSets.auto.saveFailed'), message: r?.message ?? apiErrorMessage(err) });
    },
  });

  return (
    <Box style={{ display: 'flex', alignItems: 'center', gap: 14, paddingLeft: 20, flexWrap: 'wrap' }}>
      <Switch
        size="xs"
        label={t('geoSets.auto.label')}
        checked={set.autoRollout}
        disabled={save.isPending}
        onChange={(e) => save.mutate({ autoRollout: e.currentTarget.checked })}
        styles={{ label: { fontFamily: MONO, fontSize: 10, color: MIST } }}
      />
      {set.autoRollout && (
        <>
          <TextInput
            size="xs"
            style={{ width: 150 }}
            placeholder="03:00-05:00"
            aria-label={t('geoSets.auto.window', { tz })}
            value={shown}
            error={!draft.ok}
            onChange={(e) => setText(e.currentTarget.value)}
          />
          <Text style={{ fontFamily: MONO, fontSize: 10, color: FAINT }}>{t('geoSets.auto.window', { tz })}</Text>
          <GhostButton disabled={!dirty || save.isPending} onClick={() => draft.ok && save.mutate({ autoRolloutWindow: draft.value })}>
            {t('geoSets.auto.save')}
          </GhostButton>
        </>
      )}
      <Text style={{ fontFamily: DISPLAY, fontSize: 11, color: DIM, flexBasis: '100%' }}>
        {set.autoRollout ? t('geoSets.auto.windowHint') : t('geoSets.auto.hint')}
      </Text>
    </Box>
  );
}
