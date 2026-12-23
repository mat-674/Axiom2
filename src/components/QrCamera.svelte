<script lang="ts">
  import { onMount } from 'svelte';
  let {
    accept,
    close,
    fail,
  }: { accept: (data: string) => boolean; close: () => void; fail: (message: string) => void } = $props();
  let video: HTMLVideoElement;
  let hint = $state('Разрешите доступ к камере');
  onMount(() => {
    const preview = video;
    let stopped = false;
    let stream: MediaStream | undefined;
    let timer: number;
    function stop() {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      preview.srcObject = null;
    }
    function cancel() {
      stop();
      close();
    }
    function visibility() {
      // Android hides the WebView while its permission dialog owns focus.
      // Do not cancel the pending request before the user has answered it.
      if (stream && document.hidden) cancel();
    }
    function unavailable(e: unknown) {
      if (stopped) return;
      stop();
      fail(
        e instanceof DOMException && e.name === 'NotAllowedError'
          ? 'Нет доступа к камере. Разрешите его в настройках Android или выберите фото.'
          : 'Камера недоступна. Закройте другие приложения камеры или выберите фото.',
      );
    }
    async function start() {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
        audio: false,
      });
      if (stopped) return stop();
      if (document.hidden) {
        // Permission results can precede the Activity's onResume.
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (stopped) return;
        if (document.hidden) return cancel();
      }
      stream.getVideoTracks()[0]?.addEventListener('ended', unavailable, { once: true });
      video.srcObject = stream;
      await video.play();
      const { default: decode } = await import('jsqr');
      if (stopped) return;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      hint = 'Наведите камеру на QR-код Axiom2';
      function scan() {
        if (stopped) return;
        try {
          if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
            const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const result = decode(data.data, data.width, data.height);
            if (result) {
              if (accept(result.data)) return cancel();
              hint = 'Это не QR-код Axiom2. Попробуйте другой.';
            }
          }
          timer = window.setTimeout(scan, 180);
        } catch (e) {
          unavailable(e);
        }
      }
      scan();
    }
    document.addEventListener('visibilitychange', visibility);
    void start().catch(unavailable);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  });
</script>

<div class="scanner">
  <video bind:this={video} muted playsinline></video>
  <p role="status">{hint}</p>
  <button class="secondary" onclick={close}>Отмена</button>
</div>

<style>
  .scanner {
    margin: 12px 0;
    text-align: center;
  }
  video {
    display: block;
    width: 100%;
    max-height: 40dvh;
    border-radius: var(--radius-panel);
    background: #111;
    object-fit: contain;
  }
</style>
