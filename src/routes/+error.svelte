<script lang="ts">
	import { goto } from '$app/navigation';
	import { appPath } from '#lib/utils/paths.ts';
	import { onMount } from 'svelte';

	onMount(() => {
		goto(appPath('/'), { replace: true });
	});
</script>
