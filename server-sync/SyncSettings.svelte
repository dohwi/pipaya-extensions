<script>
	import { untrack } from 'svelte';
	import { Accordion, Button, Segmented, Select, Switch, ext } from 'pipaya';

	let { fields, settings, disabled, save, call, fallback } = $props();
	const uid = $props.id();
	const ko = $derived(ext.language.startsWith('ko'));
	const groups = $derived([
		{ id: 'connection', title: ko ? '연결' : 'Connection', keys: ['role', 'shareCode', 'remoteUrl', 'followerName'] },
		{ id: 'access', title: ko ? '공유' : 'Sharing', keys: ['syncLocalExtensions', 'syncSecrets', 'shareSecrets', 'allowMcpSecretPatterns', 'syncPortableFiles', 'portableDevices'] },
		{ id: 'sessions', title: ko ? '세션' : 'Sessions', keys: ['peerEnabled', 'peerPrimary', 'peerAuto', 'peerAllowlist', 'peerRead', 'peerCreate', 'peerManage'] },
	]);

	let edits = $state({});
	let original = $state({});
	let active = $state('connection');
	let details = $state(false);
	let sending = $state(false);
	let result = $state('');
	let reload = $state(0);
	let devices = $state.raw(undefined);
	let manual = $state(false);
	const locked = $derived(disabled || sending);
	const stored = $derived(Object.fromEntries(fields.map(f => [f.key, settings?.[f.key] ?? f.default])));
	const values = $derived({ ...stored, ...edits });
	const dirty = $derived(Object.keys(edits));
	const stale = $derived(dirty.some(k => !visible.some(f => f.key === k) || (original[k] !== stored[k] && edits[k] !== stored[k])));
	const showDevices = $derived(!manual && active === 'access' && values.role === 'primary' && stored.role === 'primary');
	const visible = $derived(fields.filter(f => !f.when || values[f.when.key] === f.when.equals));
	const compatible = $derived(fields.length === 18 && fields.every(f => f.key === 'paused' || groups.some(g => g.keys.includes(f.key))));

	const tabs = $derived(groups.map(group => ({
		id: group.id,
		label: group.title,
		edited: group.keys.some(key => dirty.includes(key)),
		domId: `${uid}-tab-${group.id}`,
		controls: `${uid}-panel-${group.id}`,
	})));

	function edit(key, value) {
		if (locked) return;
		// A hidden draft must never grant access after changing roles or disabling peers.
		for (const f of fields) {
			if (f.when?.key === key && f.when.equals !== value) {
				delete edits[f.key];
				delete original[f.key];
			}
		}
		result = '';
		if (value === stored[key]) { delete edits[key]; delete original[key]; return; }
		if (!Object.hasOwn(edits, key)) original[key] = stored[key];
		edits[key] = value;
	}
	function discard() { edits = {}; original = {}; result = ''; }
	async function submit(event) {
		event.preventDefault();
		if (locked || !dirty.length || stale) return;
		sending = true;
		try {
			await save({ ...edits });
			discard();
			result = 'ok';
		} catch { result = 'error'; }
		finally { sending = false; }
	}

	// Fetch only when opened, never place a paired device list on the shared panel.
	$effect(() => {
		void reload;
		devices = undefined;
		if (!showDevices) return;
		let alive = true;
		// The host replaces the spread props on every panel update. Do not refetch on heartbeats.
		untrack(() => call('recipientDevices', {})).then(response => {
			if (alive) devices = response.devices;
		}).catch(() => { if (alive) devices = null; });
		return () => { alive = false; };
	});
	function selection(raw) {
		if (raw === '') return [];
		if (typeof raw !== 'string' || raw.length > 1400) return null;
		const ids = raw.split(',').map(id => id.trim());
		return ids.length <= 64 && ids.every(id => /^[a-f0-9]{16}$/.test(id)) ? [...new Set(ids)] : null;
	}
	const selected = $derived(selection(values.portableDevices));
	const recipients = $derived.by(() => {
		const names = new Map((devices ?? []).map(d => [d.id, d.name]));
		for (const id of selected ?? []) if (!names.has(id)) names.set(id, devices ? (ko ? '페어링 해제됨' : 'No longer paired') : (ko ? '기존 선택' : 'Previously selected'));
		return [...names];
	});
</script>

{#snippet recipientPicker(field)}
	<div role="group" aria-labelledby={uid + field.key} class="sync-rows">
		<div class="sync-field">
			<div class="sync-line">
				<span id={uid + field.key}>{field.label}</span>
				{#if stored.role === 'primary'}
					<Button size="sm" disabled={locked || devices === undefined} onclick={() => reload++}>{ko ? '목록 새로고침' : 'Refresh list'}</Button>
				{/if}
			</div>
			<p>{ko ? '음성 키와 공유 파일을 받을 기기만 선택하세요. 이름이 같으면 ID를 확인하세요.' : 'Choose recipients of voice keys and shared files. Check IDs when names match.'}</p>
		</div>
		{#if stored.role !== 'primary'}
			<p>{ko ? '기준 서버로 저장한 뒤 기기를 선택하세요.' : 'Save the primary role before choosing devices.'}</p>
		{:else if selected === null}
			<p class="sync-error">{ko ? '기존 기기 목록의 형식이 잘못되었습니다.' : 'Invalid saved device list.'}</p>
			<Button size="sm" disabled={locked} onclick={() => edit(field.key, '')}>{ko ? '기기 선택 초기화' : 'Clear selection'}</Button>
		{:else if devices === undefined}
			<p role="status">{ko ? '불러오는 중…' : 'Loading…'}</p>
		{:else}
			{#if !devices}<p class="sync-error" role="status">{ko ? '목록을 불러오지 못했습니다. 관리자 연결을 확인하세요.' : 'Cannot load devices. Check your admin connection.'}</p>{/if}
			{#each recipients as [id, name] (id)}
				{@const on = selected.includes(id)}
				<div class="sync-field">
					<div class="sync-line">
						<bdi>{name}</bdi>
						<Switch label={`${name} · ${id}`} checked={on} disabled={locked || (!on && selected.length >= 64)}
							onchange={checked => edit(field.key, (checked ? [...selected, id] : selected.filter(item => item !== id)).join(','))} />
					</div>
					<p dir="ltr">{id}</p>
				</div>
			{:else}
				{#if devices}<p>{ko ? '연결된 기기가 없습니다.' : 'No paired devices.'}</p>{/if}
			{/each}
		{/if}
	</div>
{/snippet}

{#snippet controls(items)}
	{#each items as field (field.key)}
		{@const id = uid + field.key}
		{@const value = values[field.key]}
		{#if field.key === 'portableDevices'}
			{@render recipientPicker(field)}
		{:else}
			<div class="sync-field">
				{#if field.type === 'boolean'}
					<div class="sync-line">
						<span>{field.label}</span>
						<Switch label={field.label} describedby={id + '-hint'} checked={value === true} disabled={locked} onchange={on => edit(field.key, on)} />
					</div>
				{:else if field.type === 'select'}
					<div class="sync-line">
						<label for={id}>{field.label}</label>
						<Select {id} {value} size="sm" width="min(60%, 200px)" options={field.options} disabled={locked} describedby={id + '-hint'} onchange={next => edit(field.key, next)} />
					</div>
				{:else}
					<label for={id}>{field.label}</label>
					<input {id} {value} type={field.key === 'shareCode' ? 'password' : 'text'} placeholder={field.placeholder ?? ''} disabled={locked}
						autocomplete="off" spellcheck="false" aria-describedby={id + '-hint'} oninput={event => edit(field.key, event.currentTarget.value)} />
				{/if}
				<p id={id + '-hint'}>{field.description}</p>
			</div>
		{/if}
	{/each}
{/snippet}

{#if manual || !compatible}
	{@render fallback()}
{:else}
	<form class="sync-rows" onsubmit={submit}>
		{@render controls(visible.filter(f => f.key === 'paused'))}
		<Segmented tabs variant="underline" label={ko ? '설정 항목' : 'Settings section'} options={tabs}
			value={active} onchange={next => active = next}>
			{#snippet option(tab)}
				{tab.label}
				{#if tab.edited}
					<span class="sync-mark" aria-hidden="true"></span>
					<span class="sr-only">{ko ? '변경됨' : 'Edited'}</span>
				{/if}
			{/snippet}
		</Segmented>
		{#each groups as group (group.id)}
			<div role="tabpanel" id={`${uid}-panel-${group.id}`} aria-labelledby={`${uid}-tab-${group.id}`} hidden={active !== group.id}>
				{#if active === group.id}
					{@const items = visible.filter(f => group.keys.includes(f.key))}
					<div class="sync-rows">
						{#if group.id === 'connection'}
							{@render controls(items.filter(f => f.key === 'role' || f.key === 'shareCode'))}
							{#if values.role === 'follower'}
								<Accordion open={details} onchange={on => details = on}>
									{#snippet head()}
										<span>{ko ? '서버 주소 및 기기 이름' : 'Server address and device name'}</span>
										{#if dirty.includes('remoteUrl') || dirty.includes('followerName')}<span class="sync-summary">{ko ? '변경됨' : 'Edited'}</span>{/if}
									{/snippet}
									<div class="sync-rows">{@render controls(items.filter(f => f.key === 'remoteUrl' || f.key === 'followerName'))}</div>
								</Accordion>
							{/if}
						{:else}
							{@render controls(items)}
						{/if}
					</div>
				{/if}
			</div>
		{/each}
		{#if stale}<p role="alert" class="sync-error">{ko ? '다른 곳에서 설정이 변경됐습니다. 변경을 취소하고 다시 확인하세요.' : 'Settings changed elsewhere. Discard edits and review again.'}</p>
		{:else if result === 'error'}<p role="alert" class="sync-error">{ko ? '저장하지 못했습니다. 입력값과 연결을 확인하세요.' : 'Not saved. Check the values and connection.'}</p>
		{:else if result === 'ok'}<p role="status">{ko ? '저장했습니다.' : 'Saved.'}</p>{/if}
		{#if dirty.length}
			<div class="sync-line sync-actions">
				<Button size="sm" variant="ghost" disabled={locked} onclick={discard}>{ko ? '변경 취소' : 'Discard edits'}</Button>
				<Button size="sm" variant="primary" type="submit" disabled={locked || stale}>{ko ? '설정 저장' : 'Save settings'}</Button>
			</div>
		{:else if active === 'connection'}
			<div class="sync-editor">
				<Button size="sm" variant="ghost" disabled={locked} onclick={() => manual = true}>{ko ? '기본 편집기' : 'Standard editor'}</Button>
			</div>
		{/if}
	</form>
{/if}

<style>
	.sync-rows, .sync-field { display: flex; flex-direction: column; gap: 12px; min-width: 0; font-size: var(--fs-sm); font-weight: 550; line-height: 20px; overflow-wrap: anywhere; }
	form.sync-rows { margin: 0; }
	/* Keep the accordion text and expanded controls on the same line as the other fields. */
	.sync-rows :global(.acc.line > .head), .sync-rows :global(.acc.line > .body > .inner) { padding-inline: 0; }
	.sync-rows :global([role="tablist"] > [role="tab"]) { flex-basis: 0; min-width: max-content; padding-inline: 8px; }
	.sync-mark { position: absolute; inset-inline-end: 1px; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
	.sync-editor, .sync-actions { border-top: 1px solid var(--border); padding-top: 12px; }
	.sync-actions { flex-wrap: wrap; }
	/* Align ghost text with the field labels, allowing for the button's 1px border. */
	.sync-editor :global(button), .sync-actions :global(button:first-child) { margin-inline-start: -8px; padding-inline: calc(8px - 1px); color: var(--text-dim); }
	@media (max-width: 640px) {
		.sync-actions :global(button), .sync-editor :global(button) { min-height: var(--control-h); }
	}
	.sync-summary { margin-inline-start: auto; font-weight: 400; color: var(--text-dim); }
	.sync-field { gap: 4px; }
	.sync-line { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.sync-line :global(.sel) { flex: none; }
	p { margin: 0; font-size: var(--fs-xs); font-weight: 400; color: var(--text-dim); line-height: 18px; }
	.sync-error { color: var(--danger); }
	input { box-sizing: border-box; width: 100%; height: var(--control-h); padding-inline: 12px; background: var(--bg-code); color: var(--text); border: 1px solid var(--border-strong); border-radius: var(--radius-control); font-size: var(--fs-lg); }
</style>
