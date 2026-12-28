<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as m from '#lib/paraglide/messages.js';
  import ModalBackdrop from './ModalBackdrop.svelte';

  /**
   * The frame of a small form dialog: title with a close button, the form (children,
   * usually a `.modal-body` the host styles) and Cancel / submit buttons.
   */
  interface Props {
    title: string;
    ariaLabel: string;
    /** px; 420 by default */
    width?: number;
    testid?: string;
    submitLabel: string;
    submitDisabled: boolean;
    submitTestid?: string;
    onsubmit: () => void;
    onclose: () => void;
    children: Snippet;
  }

  let { title, ariaLabel, width, testid, submitLabel, submitDisabled, submitTestid, onsubmit, onclose, children }: Props = $props();
</script>

<ModalBackdrop {onclose}>
  <div class="modal" data-testid={testid} role="dialog" aria-modal="true" aria-label={ariaLabel} style:width={width ? `${width}px` : undefined}>
    <div class="modal-header">
      <span class="modal-title">{title}</span>
      <button class="close-btn" onclick={onclose} aria-label={m.action_close()}>✕</button>
    </div>

    {@render children()}

    <div class="modal-footer">
      <button class="btn-cancel" onclick={onclose}>{m.action_cancel()}</button>
      <button class="btn-submit" data-testid={submitTestid} onclick={onsubmit} disabled={submitDisabled}>
        {submitLabel}
      </button>
    </div>
  </div>
</ModalBackdrop>

<style>
  .modal {
    background: white;
    border-radius: 10px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
    width: 420px;
    max-width: 90vw;
    display: flex;
    flex-direction: column;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid #e2e8f0;
  }

  .modal-title {
    font-size: 14px;
    font-weight: 600;
    color: #1e293b;
  }

  .close-btn {
    background: none;
    border: none;
    font-size: 14px;
    color: #94a3b8;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 4px;
    line-height: 1;
  }

  .close-btn:hover {
    color: #ef4444;
    background: #fee2e2;
  }

  .modal-footer {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 14px 18px;
    border-top: 1px solid #e2e8f0;
  }

  .btn-cancel {
    background: none;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 6px 16px;
    font-size: 13px;
    color: #64748b;
    cursor: pointer;
  }

  .btn-cancel:hover {
    background: #f1f5f9;
  }

  .btn-submit {
    background: #3b82f6;
    color: white;
    border: none;
    border-radius: 6px;
    padding: 6px 16px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
  }

  .btn-submit:disabled {
    background: #93c5fd;
    cursor: not-allowed;
  }

  .btn-submit:not(:disabled):hover {
    background: #2563eb;
  }
</style>
