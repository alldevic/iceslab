import { countryFlag } from '@/lib/domain/countries';
import { NodeNotFound } from '@/contours/nodes/components/NodeEdit/NodeNotFound';
import { Box, Stack, Text, UnstyledButton } from '@mantine/core';
import { ChainIcon, TrashIcon } from '@/contours/nodes/components/NodeEdit/icons';
import { DotChip } from '@/contours/nodes/components/NodeEdit/DotChip';
import { EgressCard } from '@/contours/nodes/components/NodeEdit/EgressCard';
import { HostsPanel } from '@/contours/nodes/components/NodeEdit/HostsPanel';
import { NodeParamsForm } from '@/contours/nodes/components/NodeEdit/NodeParamsForm';
import { PlainButton } from '@/contours/nodes/components/NodeEdit/PlainButton';
import { ResolvedRoutes } from '@/contours/nodes/components/NodeEdit/ResolvedRoutes';
import { Sep } from '@/contours/nodes/components/NodeEdit/Separators';
import { SyncRefusalStrip } from '@/ui/SyncRefusalStrip';
import { SyncStatusStrip } from '@/contours/nodes/components/NodeEdit/SyncStatusStrip';
import { NodeAdapterLines } from '@/contours/nodes/components/NodeEdit/NodeAdapterLines';
import { SystemPanel } from '@/contours/nodes/components/NodeEdit/SystemPanel';
import { TabButton } from '@/contours/nodes/components/NodeEdit/TabButton';
import { useNodeEditForm } from '@/contours/nodes/components/NodeEdit/useNodeEditForm';
import { CoresPanel } from '@/contours/nodes/components/NodeEdit/CoresPanel';
import { DnsEditor } from '@/contours/nodes/components/NodeEdit/DnsEditor';
import { AMBER, CARD, DISPLAY, HAIRLINE, MIST, MONO, MOSS, RED, SNOW, VIOLET, WELL } from '@/contours/nodes/lib/colors';
import { refusalOf } from '@/lib/domain/syncRefusal';
import { chainFacts } from '@/lib/domain/chainStatus';
import { ChainStatusLine } from '@/ui/ChainStatusLine';
import { ChainRefusedHint } from '@/contours/nodes/components/NodeEdit/ChainRefusedHint';
import { ServerIcon } from '@/contours/nodes/components/NodeCreate/icons';
import { useEffect } from 'react';
import { nodeIntentWords } from '@/lib/domain/engines';
import { useTranslation } from 'react-i18next';
import { notifications } from '@mantine/notifications';
import {
  deleteNode,
} from '@/lib/domain/nodes';
import { confirmBootstrapReissue, confirmNodeDelete } from '@/contours/nodes/components/nodeConfirm';
import { showNodeDeleteFailed } from '@/contours/nodes/components/nodeDeleteToast';
import { awgGenerationsKnown } from '@/lib/domain/nodeFields';
import { NodePayloadModal } from '@/contours/nodes/components/NodePayloadModal';
import { apiErrorMessage } from '@/lib/net/client';
import { loadView } from '@/lib/ui/loadView';
import { LoadFailed } from '@/ui/LoadFailed';

/**
 * A registered node, as a page with tabs. Parameters is what the panel stores
 * about the machine; Routes is what leaves through it. The two never share a
 * screen because they answer different questions and are saved separately.
 */

export function NodeEditPage() {
  const { t } = useTranslation();
  const {
    issuedBootstrap,
    setIssuedBootstrap,
    tab,
    setTab,
    id,
    navigate,
    qc,
    nodesQuery,
    node,
    regionsQuery,
    hostsQuery,
    form,
    dashNode,
    metrics,
    cascade,
    isBalancerEntry,
    reachablePolicies,
    profileById,
    bindingById,
    saveMutation,
    warpMutation,
    exposureMutation,
    certMutation,
    bootstrapMutation,
    statusTone,
    egress,
    nodePoliciesQuery,
    syncQuery,
    policyRefusal,
    coreRefusal,
    enginesKnown,
    enginesRefusal,
    fleetQuery,
    cascadeFailure,
    syncFailure,
    regionsFailure,
    nodePoliciesFailure,
    reachFailure,
  } = useNodeEditForm();

  // `#cores`: the deploy window and the host form link here for a core the
  // node lacks; `#dns`: the DNS list of nodes links to the editor. Scrolled once the node has loaded, since the section is not in
  // the page before that, and a beat later: the cards above it fill from their
  // own queries and would push it back down.
  const loaded = node !== undefined;
  useEffect(() => {
    const anchor = window.location.hash.slice(1);
    if (!loaded || (anchor !== 'cores' && anchor !== 'dns')) return;
    const timer = setTimeout(() => {
      document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 600);
    return () => clearTimeout(timer);
  }, [loaded]);

  // The id in the URL may match nothing: show the fallback rather than an
  // editor bound to a node that is not there.
  // A failed list is not «no such node» (A-141).
  if (!node && loadView(nodesQuery) === 'failed') {
    return <LoadFailed message={apiErrorMessage(nodesQuery.error)} onRetry={() => void nodesQuery.refetch()} />;
  }
  if (!node) {
    return <NodeNotFound isLoading={nodesQuery.isLoading} onBack={() => navigate('/nodes')} />;
  }

  // После guard, а не до него: до него `node` это `Node | undefined`, и
  // считать отказ там значит тащить неопределённость через всю страницу.
  const refusal = refusalOf(node);
  const chain = chainFacts(node);

  return (
    <Stack gap={20}>
      {/* The re-issued token's install command, shown rather than only copied
          (A-147): on plain http there is no clipboard API to copy it with. */}
      {issuedBootstrap && (
        <NodePayloadModal
          opened
          onClose={() => setIssuedBootstrap(null)}
          nodeName={node.name}
          payload=""
          bootstrap={issuedBootstrap}
        />
      )}
      {/* Page bar */}
      <Box
        style={{
          display: 'flex',
          alignItems: 'center',
          height: 64,
          padding: '8px 8px 8px 14px',
          borderRadius: 10,
          backgroundColor: CARD,
          border: `1px solid ${HAIRLINE}`,
        }}
      >
        <Box style={{ display: 'flex', alignItems: 'center', gap: 11, paddingRight: 14, flexShrink: 0 }}>
          <Box
            style={{
              width: 36,
              height: 36,
              borderRadius: 8,
              backgroundColor: `${MOSS}1A`,
              border: `1px solid ${MOSS}33`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ServerIcon size={18} color={MOSS} />
          </Box>
          {node.countryCode && (
            <Text style={{ fontSize: 15, lineHeight: '15px' }}>{countryFlag(node.countryCode)}</Text>
          )}
          <Text style={{ fontFamily: DISPLAY, fontSize: 17, fontWeight: 600, lineHeight: '22px', color: SNOW }}>
            {node.name}
          </Text>
          {/* Ядра, на которые нода настроена (intendedEngines), множество в
              одном порядке. Намерение, не отчёт: что стоит, говорит «Ядра». */}
          {node.intendedEngines && (
            <Text
              title={t('nodeEdit.intendedEnginesHint')}
              style={{ fontFamily: MONO, fontSize: 12, lineHeight: '16px', color: MIST, whiteSpace: 'nowrap' }}
            >
              {nodeIntentWords(node, t)}
            </Text>
          )}
        </Box>
        <Box style={{ width: 1, height: 26, backgroundColor: HAIRLINE, flexShrink: 0 }} />
        <Box style={{ display: 'flex', alignItems: 'center', gap: 12, flex: 1, minWidth: 0, paddingLeft: 14 }}>
          <DotChip color={statusTone}>{node.status}</DotChip>
          <Text style={{ fontFamily: MONO, fontSize: 11, lineHeight: '14px', color: MIST }}>{node.address}</Text>
          {cascade && (
            <>
              <Sep />
              <Box
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 20,
                  paddingInline: 8,
                  borderRadius: 5,
                  backgroundColor: `${VIOLET}1A`,
                  border: `1px solid ${VIOLET}33`,
                }}
              >
                <ChainIcon size={13} color={VIOLET} />
                <Text style={{ fontFamily: MONO, fontSize: 10, lineHeight: '12px', color: VIOLET }}>
                  {cascade.cascade.name} · {t(`nodeEdit.role.${cascade.role}`)}
                </Text>
              </Box>
            </>
          )}
          {/* Unsaved work is stated in the bar, not implied by an enabled
              button: the Save button looks the same either way. */}
          {form.isDirty() && (
            <>
              <Sep />
              <Box style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Box style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: AMBER }} />
                <Text
                  style={{
                    fontFamily: MONO,
                    fontSize: 10,
                    letterSpacing: '0.12em',
                    lineHeight: '12px',
                    textTransform: 'uppercase',
                    color: AMBER,
                  }}
                >
                  {t('nodeEdit.unsaved')}
                </Text>
              </Box>
            </>
          )}
        </Box>
        <Box style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 10, flexShrink: 0 }}>
          <PlainButton icon="key" strong onClick={() => confirmBootstrapReissue(node, t, () => bootstrapMutation.mutate())}>
            {t('nodeEdit.reissue')}
          </PlainButton>
          <UnstyledButton
            type="button"
            onClick={() =>
              // One window with the list (spec frontend-nodes): any cascade, on or
              // off, locks the button (1bf18ca), a refusal is said in words (E28).
              confirmNodeDelete(node, t, async () => {
                try {
                  await deleteNode(node.id);
                } catch (err) {
                  showNodeDeleteFailed(err, t);
                  return;
                }
                qc.invalidateQueries({ queryKey: ['nodes'] });
                qc.invalidateQueries({ queryKey: ['node', id] });
                notifications.show({ color: 'green', message: t('nodeConfirm.deleted') });
                navigate('/nodes');
              })
            }
            style={{
              width: 38,
              height: 38,
              borderRadius: 8,
              backgroundColor: WELL,
              border: `1px solid ${HAIRLINE}`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <TrashIcon size={15} color={RED} />
          </UnstyledButton>
          <Box style={{ width: 1, height: 24, backgroundColor: HAIRLINE, flexShrink: 0 }} />
          <PlainButton onClick={() => navigate('/nodes')}>{t('common.cancel')}</PlainButton>
          <PlainButton
            icon="tick"
            strong
            disabled={saveMutation.isPending}
            onClick={() => {
              if (!form.validate().hasErrors) saveMutation.mutate();
            }}
          >
            {t('common.save')}
          </PlainButton>
        </Box>
      </Box>

      {/* Tabs */}
      <Box style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <TabButton active={tab === 'params'} onClick={() => setTab('params')} icon="server">
          {t('nodeEdit.tabParams')}
        </TabButton>
        <TabButton
          active={tab === 'routes'}
          onClick={() => setTab('routes')}
          icon="route"
          badge={cascade ? 1 : 0}
        >
          {t('nodeEdit.tabRoutes')}
        </TabButton>
      </Box>

      {/* Above the tabs' content, not inside one of them: an unapplied config
          is true of the node, not of the sheet the operator happens to have
          open, and it is the first thing worth knowing on this page.

          Отказ вытесняет «ещё не применено», а не встаёт рядом с ним: это одно
          и то же событие, только с причиной, и две полосы подряд про один пуш
          читаются как две разные беды. */}
      {refusal ? <SyncRefusalStrip refusal={refusal} /> : <SyncStatusStrip status={syncQuery.data} failure={syncFailure} />}
      <NodeAdapterLines status={syncQuery.data} />

      {/* Рядом с отказом ядра, но отдельной сущностью: конфиг и процесс цепи
          ломаются независимо, и объединять их значит прятать одно за другим. */}
      {chain && <ChainStatusLine facts={chain} />}
      <ChainRefusedHint node={node} />

      {tab === 'params' && (
        <>
          <Box style={{ display: 'flex', alignItems: 'flex-start', gap: 20, width: '100%' }}>
            <Box style={{ display: 'flex', flexDirection: 'column', gap: 20, flex: 1, minWidth: 0 }}>
              <NodeParamsForm
                regionsQuery={regionsQuery}
                form={form}
                id={id}
                node={node}
                nodePoliciesQuery={nodePoliciesQuery}
                policyRefusal={policyRefusal}
                enginesKnown={enginesKnown}
                enginesRefusal={enginesRefusal}
                regionsFailure={regionsFailure}
                nodePoliciesFailure={nodePoliciesFailure}
              />

              <EgressCard navigate={navigate} cascade={cascade} warpMutation={warpMutation} egress={egress} cascadeFailure={cascadeFailure} />

              {/* Состав ядер приходит от самой ноды, поэтому секция стоит
                  рядом с параметрами, а не в системной панели справа: это
                  свойство ноды, а не метрика хоста. */}
              <Box id="cores" style={{ scrollMarginTop: 16 }}>
                <CoresPanel
                  node={node}
                  // Выбор версии живёт в форме ноды и уходит её «Сохранить».
                  // Сервер старше поля (ключа нет в ответе): выбора нет вовсе.
                  intent={node.coreVersions !== undefined ? form.values.coreVersions : undefined}
                  onIntent={(next) => form.setFieldValue('coreVersions', next)}
                  refusal={coreRefusal}
                  awgGenerationsKnown={awgGenerationsKnown(fleetQuery.data)}
                />
              </Box>

              {/* Who answers the name lookups of this node's users. Saved with
                  the rest of the form, so the sync strip above says when the
                  push landed. */}
              <Box id="dns" style={{ scrollMarginTop: 16 }}>
                <DnsEditor
                  value={form.values.dns}
                  onChange={(next) => form.setFieldValue('dns', next)}
                  cores={node.cores?.cores}
                  carried={node.carriedDns}
                  deferred={node.deferredDns}
                />
              </Box>
            </Box>

            <SystemPanel
              node={node}
              hostsQuery={hostsQuery}
              dashNode={dashNode}
              metrics={metrics}
              exposureMutation={exposureMutation}
              certMutation={certMutation}
            />
          </Box>

          <HostsPanel navigate={navigate} qc={qc} node={node} hostsQuery={hostsQuery} profileById={profileById} bindingById={bindingById} id={id} />
        </>
      )}

      {tab === 'routes' && (
        <ResolvedRoutes
          node={node}
          cascade={cascade}
          isBalancerEntry={isBalancerEntry}
          policies={reachablePolicies}
          egressLabel={egress === 'warp' ? t('nodeEdit.egressWarp') : t('nodeEdit.egressDirect')}
          nodePoliciesQuery={nodePoliciesQuery}
          cascadeUnknown={egress === 'unknown'}
          cascadeFailure={cascadeFailure}
          policiesFailure={reachFailure}
        />
      )}
    </Stack>
  );
}

/**
 * What the panel actually assembled for this node, read-only. The rules are
 * evaluated top to bottom by the core, so the list is printed in that order and
 * a rule that a rule above already swallowed is struck out instead of hidden:
 * the operator wrote it, and silently dropping it would look like a panel bug.
 */


