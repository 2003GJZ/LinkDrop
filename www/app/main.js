(function initMain(global) {
  const { createApp, ref, computed, watch, onMounted, onBeforeUnmount, nextTick, toRaw } = Vue;
  const core = global.InternalChatCore;
  const peerState = global.InternalChatPeerState || {};
  const { pinia, useAppStore, useChatStore, useUserStore } = global.InternalChatStores;
  const MANUAL_ADVANCED_HISTORY_KEY = 'internal_chat_manual_advanced_history_v1';

  const app = createApp({
    setup() {
      const appStore = useAppStore();
      const chatStore = useChatStore();
      const userStore = useUserStore();

      const messageInput = ref('');
      const nicknameInput = ref('');
      const passwordInput = ref('');
      const newRoomName = ref('');
      const networkOptions = ref([{ id: 'auto', label: '自动（不限制）', lanKey: '', prefix: '' }]);
      const detectedLocalIps = ref([]);
      const selectedNetworkOption = ref('auto');
      const detectingNetworkOptions = ref(false);
      const useManualAdvanced = ref(false);
      const manualLanKeyInput = ref('');
      const manualCandidatePrefixInput = ref('');
      const manualHostCandidatesOnlyInput = ref(false);
      const manualLanKeyHistory = ref([]);
      const manualCandidatePrefixHistory = ref([]);
      const showPublicRoomManager = ref(true);
      const showNetworkPanel = ref(false);
      const manualSpeedTesting = ref(false);
      const lastManualSpeedTestAt = ref('');
      const networkWidgetRef = ref(null);
      const messagesContainer = ref(null);
      const fileInput = ref(null);
      const fileSendMode = ref('all');
      const showFileTargetModal = ref(false);
      const selectableFileTargets = ref([]);
      const selectedFileTargetIds = ref([]);
      const pendingUploadFile = ref(null);
      const showShareModal = ref(false);
      const showConnectionHintModal = ref(false);
      const selectedShareHost = ref('');
      const shareUrl = ref('');
      const shareQrDataUrl = ref('');
      const shareQrLoading = ref(false);
      const activeFileTransfer = ref(null);
      const transferControl = ref(null);
      const showAnnotationModal = ref(false);
      const annotationCanvasRef = ref(null);
      const annotationCanvasWrapRef = ref(null);
      const annotationBaseImage = ref(null);
      const annotationSourceUrl = ref('');
      const annotationSourceName = ref('');
      const annotationTool = ref('rect');
      const annotationColor = ref('#ff4d4f');
      const annotationAnnotations = ref([]);
      const annotationDraft = ref(null);
      const annotationPointerStart = ref(null);
      const annotationDrawing = ref(false);
      const annotationZoom = ref(1);
      const annotationTextEditor = ref(null);
      const annotationTextValue = ref('');
      const annotationTextInputRef = ref(null);
      const annotationTextComposing = ref(false);
      const capturingScreenshot = ref(false);
      const copiedMessageId = ref('');
      const annotationColorOptions = ['#ff4d4f', '#fa8c16', '#fadb14', '#52c41a', '#1677ff', '#722ed1'];
      let copiedMessageTimer = null;
      let userStateTimer = null;
      let speedTimer = null;
      let outsideClickHandler = null;
      let keydownHandler = null;

      const currentMode = computed(() => appStore.currentMode);
      const connectionStatus = computed(() => appStore.connectionStatus);
      const connectionStatusClass = computed(() => appStore.connectionStatusClass);
      const isReconnecting = computed(() => appStore.isReconnecting);
      const channelInfoText = computed(() => appStore.channelInfoText);
      const currentPublicRoomId = computed(() => appStore.currentRoomId);

      const showNicknameModal = computed({
        get: () => appStore.showNicknameModal,
        set: (val) => { appStore.showNicknameModal = val; }
      });

      const showPasswordModal = computed({
        get: () => appStore.showPasswordModal,
        set: (val) => { appStore.showPasswordModal = val; }
      });

      const showAdvancedModal = computed({
        get: () => appStore.showAdvancedModal,
        set: (val) => { appStore.showAdvancedModal = val; }
      });

      const messages = computed(() => chatStore.messages);
      const isDragging = computed(() => chatStore.isDragging);
      const toasts = computed(() => chatStore.toasts);

      const users = computed(() => userStore.users);
      const publicRooms = computed(() => userStore.publicRooms);
      const isLoadingRooms = computed(() => userStore.isLoadingRooms);
      const roomHintText = computed(() => userStore.roomHintText);
      const connectedUsersCount = computed(() => userStore.connectedUsersCount);
      const networkHealth = computed(() => userStore.networkHealth || {});
      const currentModeLabel = computed(() => {
        if (currentMode.value === 'public') {
          return '公共房间';
        }
        if (currentMode.value === 'private') {
          return '私有房间';
        }
        return '局域网';
      });
      const connectedPeerCount = computed(() => users.value.filter(user => {
        const target = unwrapUser(user);
        return target && !target.isMe && target.connected;
      }).length);
      const speedTestDescription = computed(() => {
        if (currentMode.value === 'lan') {
          return '测速按最近约 2 秒的 WebRTC 流量统计，空闲时显示 0B/s 属正常。';
        }
        return '测速按最近约 2 秒的 WebRTC 流量统计，公网/NAT 环境下波动会更明显。';
      });
      const networkDiagnosticItems = computed(() => {
        const health = networkHealth.value || {};
        const mode = currentMode.value;
        const peers = connectedPeerCount.value;
        return [
          {
            key: 'lanDirect',
            title: 'LAN直连',
            status: health.lanDirect || 'unknown',
            detail: getNetworkHealthDetail('lanDirect', health.lanDirect, mode, peers)
          },
          {
            key: 'natTraversal',
            title: 'P2P NAT穿透',
            status: health.natTraversal || 'unknown',
            detail: getNetworkHealthDetail('natTraversal', health.natTraversal, mode, peers)
          },
          {
            key: 'relayAvailable',
            title: 'Relay可用',
            status: health.relayAvailable || 'unknown',
            detail: getNetworkHealthDetail('relayAvailable', health.relayAvailable, mode, peers)
          }
        ];
      });
      const selectedFileTargetCount = computed(() => selectedFileTargetIds.value.length);
      const selectableFileTargetCount = computed(() => selectableFileTargets.value.length);
      const allFileTargetsSelected = computed(() => (
        selectableFileTargetCount.value > 0 && selectedFileTargetCount.value === selectableFileTargetCount.value
      ));
      const pendingUploadFileName = computed(() => (
        pendingUploadFile.value ? pendingUploadFile.value.name : ''
      ));
      const annotationHasBaseImage = computed(() => Boolean(annotationBaseImage.value));
      const annotationCanUndo = computed(() => annotationAnnotations.value.length > 0);
      const annotationZoomText = computed(() => `${Math.round(annotationZoom.value * 100)}%`);
      const annotationStageStyle = computed(() => {
        const size = getAnnotationCanvasSize();
        if (!size.width || !size.height) {
          return {};
        }
        return {
          width: `${Math.max(1, Math.round(size.width * annotationZoom.value))}px`,
          height: `${Math.max(1, Math.round(size.height * annotationZoom.value))}px`
        };
      });
      const annotationCanvasStyle = computed(() => ({
        width: '100%',
        height: '100%'
      }));
      const annotationTextEditorStyle = computed(() => {
        const editor = annotationTextEditor.value;
        if (!editor) {
          return {};
        }
        const size = getAnnotationCanvasSize();
        const fontSize = Math.max(16, Math.round(editor.fontSize * annotationZoom.value));
        return {
          left: `${Math.round(editor.x * annotationZoom.value)}px`,
          top: `${Math.round(editor.y * annotationZoom.value)}px`,
          color: editor.color,
          fontSize: `${fontSize}px`,
          lineHeight: '1.35',
          minWidth: `${Math.max(140, Math.round(180 * annotationZoom.value))}px`,
          maxWidth: `${Math.max(220, Math.round((size.width || 1000) * annotationZoom.value * 0.5))}px`
        };
      });
      const annotationTextAnchorStyle = computed(() => {
        const editor = annotationTextEditor.value;
        if (!editor) {
          return {};
        }
        return {
          left: `${Math.round(editor.x * annotationZoom.value)}px`,
          top: `${Math.round(editor.y * annotationZoom.value)}px`,
          borderColor: editor.color
        };
      });
      const isWeChatBrowser = computed(() => /micromessenger/i.test(navigator.userAgent || ''));
      const isQQBrowser = computed(() => /(mqqbrowser| qq\/)/i.test((navigator.userAgent || '').toLowerCase()));
      const isEmbeddedMobileBrowser = computed(() => isWeChatBrowser.value || isQQBrowser.value);
      const embeddedBrowserWarnText = computed(() => {
        if (isWeChatBrowser.value) {
          return '⚠️ 当前为微信内置浏览器，传输速度可能较慢，建议右上角“…”选择“在浏览器中打开”。';
        }
        if (isQQBrowser.value) {
          return '⚠️ 当前为 QQ 内置浏览器，可能影响局域网连接与传输速度，建议在系统浏览器打开。';
        }
        return '';
      });
      const shareHostOptions = computed(() => {
        const options = [];
        const existed = new Set();
        const pushOption = (host, label) => {
          if (!host || existed.has(host)) {
            return;
          }
          existed.add(host);
          options.push({ host, label });
        };
        const currentHost = window.location.hostname;
        if (currentHost && currentHost !== 'localhost' && currentHost !== '127.0.0.1') {
          pushOption(currentHost, `${currentHost}（当前访问域名）`);
        }
        detectedLocalIps.value.forEach(ip => pushOption(ip, `${ip}（本机局域网 IP）`));
        if (currentHost) {
          pushOption(currentHost, `${currentHost}（当前）`);
        }
        return options;
      });

      const manualHistoryHostOnly = ref(false);

      function loadManualAdvancedHistory() {
        try {
          const raw = localStorage.getItem(MANUAL_ADVANCED_HISTORY_KEY);
          if (!raw) {
            return;
          }
          const parsed = JSON.parse(raw);
          const lanKeys = Array.isArray(parsed.lanKeys) ? parsed.lanKeys : [];
          const candidatePrefixes = Array.isArray(parsed.candidatePrefixes) ? parsed.candidatePrefixes : [];
          manualLanKeyHistory.value = lanKeys
            .map(item => String(item || '').trim())
            .filter(Boolean)
            .slice(0, 8);
          manualCandidatePrefixHistory.value = candidatePrefixes
            .map(item => String(item || '').trim())
            .filter(Boolean)
            .slice(0, 8);
          manualHistoryHostOnly.value = Boolean(parsed.hostCandidatesOnly);
        } catch (error) {
          console.warn('load manual advanced history failed:', error);
        }
      }

      function saveManualAdvancedHistory() {
        try {
          localStorage.setItem(MANUAL_ADVANCED_HISTORY_KEY, JSON.stringify({
            lanKeys: manualLanKeyHistory.value.slice(0, 8),
            candidatePrefixes: manualCandidatePrefixHistory.value.slice(0, 8),
            hostCandidatesOnly: Boolean(manualHistoryHostOnly.value)
          }));
        } catch (error) {
          console.warn('save manual advanced history failed:', error);
        }
      }

      function pushManualHistoryEntry(historyRef, value) {
        const trimmed = String(value || '').trim();
        if (!trimmed) {
          return;
        }
        historyRef.value = [trimmed, ...historyRef.value.filter(item => item !== trimmed)].slice(0, 8);
      }

      function rememberManualAdvancedInput({ lanKey = '', candidatePrefix = '', hostCandidatesOnly = false } = {}) {
        pushManualHistoryEntry(manualLanKeyHistory, lanKey);
        pushManualHistoryEntry(manualCandidatePrefixHistory, candidatePrefix);
        manualHistoryHostOnly.value = Boolean(hostCandidatesOnly);
        saveManualAdvancedHistory();
      }

      function applyManualAdvancedPrefill() {
        const lanKeyFromStore = (appStore.lanKey || '').trim();
        const prefixFromStore = (appStore.candidatePrefix || '').trim();
        const hasStoreConfig = Boolean(lanKeyFromStore || prefixFromStore || appStore.hostCandidatesOnly);

        manualLanKeyInput.value = lanKeyFromStore || manualLanKeyHistory.value[0] || '';
        manualCandidatePrefixInput.value = prefixFromStore || manualCandidatePrefixHistory.value[0] || '';
        manualHostCandidatesOnlyInput.value = hasStoreConfig
          ? Boolean(appStore.hostCandidatesOnly)
          : Boolean(manualHistoryHostOnly.value);
      }
      onMounted(async () => {
        appStore.initializeApp();
        loadManualAdvancedHistory();
        nicknameInput.value = appStore.nickname;
        await refreshNetworkOptions();
        syncSelectedNetworkOption();
        if (appStore.currentMode === 'public') {
          await userStore.loadPublicRooms();
          appStore.startPublicRoomRefresh();
        }
        showPublicRoomManager.value = !(appStore.currentMode === 'public' && appStore.currentRoomId);
        chatStore.loadHistory();
        setupDragAndDrop();
        userStateTimer = setInterval(() => {
          userStore.updateAllUserStates();
        }, 1500);
        speedTimer = setInterval(() => {
          userStore.updateTransferStats();
        }, 2000);
        outsideClickHandler = (event) => {
          if (!showNetworkPanel.value) {
            return;
          }
          const el = networkWidgetRef.value;
          if (el && !el.contains(event.target)) {
            showNetworkPanel.value = false;
          }
        };
        document.addEventListener('click', outsideClickHandler);
        keydownHandler = (event) => {
          handleGlobalKeydown(event);
        };
        document.addEventListener('keydown', keydownHandler);
      });

      onBeforeUnmount(() => {
        if (userStateTimer) {
          clearInterval(userStateTimer);
        }
        if (speedTimer) {
          clearInterval(speedTimer);
        }
        if (copiedMessageTimer) {
          clearTimeout(copiedMessageTimer);
        }
        if (outsideClickHandler) {
          document.removeEventListener('click', outsideClickHandler);
        }
        if (keydownHandler) {
          document.removeEventListener('keydown', keydownHandler);
        }
        document.body.classList.remove('annotation-workbench-active');
        resetAnnotationEditorState(true);
        appStore.cleanup();
      });

      watch(messages, () => {
        nextTick(() => {
          if (messagesContainer.value) {
            messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight;
          }
        });
      }, { deep: true });

      watch(showAnnotationModal, (visible) => {
        document.body.classList.toggle('annotation-workbench-active', Boolean(visible));
        if (visible) {
          showNetworkPanel.value = false;
        }
      }, { immediate: true });

      watch(annotationTool, (tool) => {
        if (tool !== 'text' && annotationTextEditor.value) {
          commitAnnotationText();
        }
      });

      watch(() => appStore.showAdvancedModal, (visible) => {
        if (visible) {
          refreshNetworkOptions();
          syncSelectedNetworkOption();
          applyManualAdvancedPrefill();
        }
      });

      watch(currentPublicRoomId, (roomId) => {
        if (appStore.currentMode !== 'public') {
          return;
        }
        showPublicRoomManager.value = !roomId;
      });

      watch(currentMode, (mode) => {
        if (mode !== 'public') {
          showPublicRoomManager.value = true;
        }
      });

      function syncSelectedNetworkOption() {
        const candidatePrefix = (appStore.candidatePrefix || '').trim();
        const lanKey = (appStore.lanKey || '').trim();
        const hostOnly = Boolean(appStore.hostCandidatesOnly);
        if (!candidatePrefix && !lanKey && !hostOnly) {
          selectedNetworkOption.value = 'auto';
          useManualAdvanced.value = false;
          return;
        }
        const matched = !hostOnly
          ? networkOptions.value.find(option => option.prefix === candidatePrefix || option.lanKey === lanKey)
          : null;
        if (matched) {
          selectedNetworkOption.value = matched.id;
          useManualAdvanced.value = false;
          return;
        }
        selectedNetworkOption.value = 'auto';
        useManualAdvanced.value = true;
      }

      async function refreshNetworkOptions() {
        if (detectingNetworkOptions.value) {
          return;
        }
        detectingNetworkOptions.value = true;
        try {
          const detectedResult = await core.detectLocalNetworks();
          const detected = detectedResult.networks || [];
          detectedLocalIps.value = detectedResult.localIps || [];
          networkOptions.value = [
            { id: 'auto', label: '自动（不限制）', lanKey: '', prefix: '' },
            ...detected
          ];
          syncSelectedNetworkOption();
        } catch (error) {
          console.error('refreshNetworkOptions failed:', error);
          networkOptions.value = [{ id: 'auto', label: '自动（不限制）', lanKey: '', prefix: '' }];
          detectedLocalIps.value = [];
          selectedNetworkOption.value = 'auto';
        } finally {
          detectingNetworkOptions.value = false;
        }
      }

      function setupDragAndDrop() {
        let dragCounter = 0;
        document.addEventListener('dragenter', (event) => {
          event.preventDefault();
          dragCounter += 1;
          if (event.dataTransfer.types.includes('Files')) {
            chatStore.isDragging = true;
          }
        });
        document.addEventListener('dragleave', (event) => {
          event.preventDefault();
          dragCounter -= 1;
          if (dragCounter <= 0) {
            dragCounter = 0;
            chatStore.isDragging = false;
          }
        });
        document.addEventListener('dragover', (event) => {
          event.preventDefault();
        });
        document.addEventListener('drop', (event) => {
          event.preventDefault();
          dragCounter = 0;
          chatStore.isDragging = false;
          if (event.dataTransfer.files.length > 0) {
            handleFileUpload(event.dataTransfer.files[0]);
          }
        });
      }

      function switchMode(mode) {
        appStore.switchMode(mode);
      }

      function unwrapUser(user) {
        if (typeof toRaw === 'function') {
          return toRaw(user);
        }
        return user;
      }

      function canSendToUser(user) {
        const target = unwrapUser(user);
        if (!target || target.isMe) {
          return false;
        }
        if (typeof target.isConnected === 'function') {
          return target.isConnected();
        }
        const pcState = target.getConnectionState ? target.getConnectionState() : target.connectionState;
        const channelState = (target.controlChannel && target.controlChannel.readyState)
          || (target.chatChannel && target.chatChannel.readyState)
          || '';
        if (peerState.canSendData) {
          return peerState.canSendData({
            isMe: target.isMe,
            pcState,
            channelState
          });
        }
        return target.isConnected ? target.isConnected() : false;
      }

      function reconnect() {
        appStore.reconnect();
      }

      async function loadPublicRooms() {
        await userStore.loadPublicRooms();
      }

      async function createAndJoinRoom() {
        const roomName = core.normalizePublicRoomName(newRoomName.value);
        if (!roomName) {
          chatStore.showToast({ type: 'warning', message: '请输入合法房间名（字母、数字、_、-）' });
          return;
        }
        newRoomName.value = roomName;
        try {
          await userStore.joinRoom(roomName);
          showPublicRoomManager.value = false;
        } catch (error) {
          chatStore.showToast({ type: 'error', message: error.message || '进入房间失败' });
        }
      }

      async function joinRoom(roomId) {
        try {
          await userStore.joinRoom(roomId);
          showPublicRoomManager.value = false;
        } catch (error) {
          chatStore.showToast({ type: 'error', message: error.message || '进入房间失败' });
        }
      }

      async function togglePublicRoomManager() {
        showPublicRoomManager.value = !showPublicRoomManager.value;
        if (showPublicRoomManager.value) {
          await userStore.loadPublicRooms();
        }
      }

      function sendMessage() {
        if (!messageInput.value.trim()) {
          return;
        }
        const message = messageInput.value;
        chatStore.addChatMessage(userStore.me.id, message, appStore.nickname);
        userStore.users.forEach(user => {
          const target = unwrapUser(user);
          if (!canSendToUser(target)) {
            return;
          }
          target.sendMessage(message).catch(() => {
          });
        });
        messageInput.value = '';
      }

      function setCopiedMessageState(messageId) {
        copiedMessageId.value = messageId || '';
        if (copiedMessageTimer) {
          clearTimeout(copiedMessageTimer);
        }
        copiedMessageTimer = setTimeout(() => {
          copiedMessageId.value = '';
          copiedMessageTimer = null;
        }, 1500);
      }

      function fallbackCopyText(text) {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', 'readonly');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        const success = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!success) {
          throw new Error('copy failed');
        }
      }

      function getMessageCopyText(message) {
        if (!message) {
          return '';
        }
        if (typeof message.rawContent === 'string' && message.rawContent) {
          return message.rawContent;
        }
        if (message.type === 'file' || message.type === 'image') {
          return message.fileName || '';
        }
        if (typeof message.content === 'string') {
          const container = document.createElement('div');
          container.innerHTML = message.content;
          return (container.textContent || container.innerText || '').trim();
        }
        return '';
      }

      async function fetchMessageBlob(message) {
        if (!message || !message.fileUrl) {
          throw new Error('未找到可复制内容');
        }
        const response = await fetch(message.fileUrl);
        if (!response.ok) {
          throw new Error('读取文件失败');
        }
        return response.blob();
      }

      function loadImageElement(url) {
        return new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('图片加载失败'));
          image.src = url;
        });
      }

      async function normalizeImageClipboardBlob(blob, imageUrl) {
        if (blob && blob.type === 'image/png') {
          return blob;
        }
        const image = await loadImageElement(imageUrl);
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth || image.width || 1;
        canvas.height = image.naturalHeight || image.height || 1;
        const context = canvas.getContext('2d');
        if (!context) {
          return blob;
        }
        context.drawImage(image, 0, 0);
        return new Promise((resolve, reject) => {
          canvas.toBlob((canvasBlob) => {
            if (!canvasBlob) {
              reject(new Error('图片转换失败'));
              return;
            }
            resolve(canvasBlob);
          }, 'image/png');
        });
      }

      async function writeTextToClipboard(text) {
        if (!text) {
          throw new Error('没有可复制的文字');
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          return;
        }
        fallbackCopyText(text);
      }

      async function writeImageToClipboard(message) {
        if (!(navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof window.ClipboardItem === 'function')) {
          throw new Error('当前浏览器不支持直接复制图片');
        }
        const sourceBlob = await fetchMessageBlob(message);
        const clipboardBlob = await normalizeImageClipboardBlob(sourceBlob, message.fileUrl);
        await navigator.clipboard.write([
          new window.ClipboardItem({
            [clipboardBlob.type || 'image/png']: clipboardBlob
          })
        ]);
      }

      async function copyMessage(message) {
        if (!message) {
          return;
        }
        try {
          if (message.type === 'image') {
            await writeImageToClipboard(message);
          } else {
            await writeTextToClipboard(getMessageCopyText(message));
          }
          setCopiedMessageState(message.id);
          chatStore.showToast({
            type: 'success',
            message: message.type === 'image' ? '图片已复制' : '内容已复制'
          });
        } catch (error) {
          const fallbackText = getMessageCopyText(message);
          if (message.type !== 'image' && fallbackText) {
            try {
              await writeTextToClipboard(fallbackText);
              setCopiedMessageState(message.id);
              chatStore.showToast({ type: 'success', message: '内容已复制' });
              return;
            } catch (fallbackError) {
            }
          }
          chatStore.showToast({
            type: 'warning',
            message: error && error.message ? error.message : '复制失败，请手动复制'
          });
        }
      }

      function buildPastedImageFile(file) {
        const sourceFile = file instanceof File ? file : null;
        const sourceBlob = sourceFile || file;
        if (!sourceBlob) {
          return null;
        }
        const mimeType = sourceBlob.type || 'image/png';
        const extension = mimeType.split('/')[1] || 'png';
        const safeExtension = extension.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
        const timestamp = new Date();
        const pad = (value) => String(value).padStart(2, '0');
        const fileName = sourceFile && sourceFile.name
          ? sourceFile.name
          : `paste-image-${timestamp.getFullYear()}${pad(timestamp.getMonth() + 1)}${pad(timestamp.getDate())}-${pad(timestamp.getHours())}${pad(timestamp.getMinutes())}${pad(timestamp.getSeconds())}.${safeExtension}`;
        try {
          return new File([sourceBlob], fileName, {
            type: mimeType,
            lastModified: Date.now()
          });
        } catch (error) {
          sourceBlob.name = fileName;
          sourceBlob.lastModified = Date.now();
          return sourceBlob;
        }
      }

      async function handleMessagePaste(event) {
        const clipboardData = event && event.clipboardData;
        const items = clipboardData && clipboardData.items ? Array.from(clipboardData.items) : [];
        const imageItem = items.find((item) => item && item.kind === 'file' && /^image\//i.test(item.type || ''));
        if (!imageItem) {
          return;
        }
        event.preventDefault();
        const imageFile = imageItem.getAsFile ? imageItem.getAsFile() : null;
        const pastedFile = buildPastedImageFile(imageFile);
        if (!pastedFile) {
          chatStore.showToast({ type: 'warning', message: '未读取到可发送的图片' });
          return;
        }
        try {
          await openAnnotationEditorFromFile(pastedFile);
        } catch (error) {
          chatStore.showToast({
            type: 'error',
            message: error && error.message ? error.message : '打开图片标注失败'
          });
        }
      }

      function selectFile() {
        fileInput.value.click();
      }

      function handleFileSelect(event) {
        const file = event.target.files[0];
        if (file) {
          handleFileUpload(file);
        }
        event.target.value = '';
      }

      function getAvailableFileTargets() {
        return userStore.users
          .map(user => unwrapUser(user))
          .filter(user => canSendToUser(user));
      }

      function clearFileTargetSelection() {
        showFileTargetModal.value = false;
        selectableFileTargets.value = [];
        selectedFileTargetIds.value = [];
        pendingUploadFile.value = null;
      }

      function cancelFileTargetSelection() {
        clearFileTargetSelection();
      }

      function toggleSelectAllFileTargets() {
        if (allFileTargetsSelected.value) {
          selectedFileTargetIds.value = [];
          return;
        }
        selectedFileTargetIds.value = selectableFileTargets.value.map(item => item.id);
      }

      async function sendFileBatch(targetUsers, file) {
        if (!Array.isArray(targetUsers) || targetUsers.length === 0) {
          chatStore.showToast({ type: 'warning', message: '没有可用的接收用户' });
          return;
        }
        let sentSuccess = 0;
        let localPreviewAdded = false;
        let cancelledByUser = false;
        for (const user of targetUsers) {
          const result = await sendFileToUser(user, file);
          if (result === 'cancelled') {
            cancelledByUser = true;
            break;
          }
          if (result === 'success') {
            sentSuccess += 1;
            if (!localPreviewAdded) {
              const localUrl = URL.createObjectURL(file);
              chatStore.addFileMessage(userStore.me.id, { name: file.name, url: localUrl }, appStore.nickname);
              localPreviewAdded = true;
            }
          }
        }
        if (cancelledByUser) {
          return;
        }
        if (sentSuccess === 0) {
          chatStore.showToast({ type: 'error', message: '文件发送失败' });
        } else if (sentSuccess < targetUsers.length) {
          chatStore.showToast({ type: 'warning', message: `部分发送成功（${sentSuccess}/${targetUsers.length}）` });
        }
      }

      function isCancelError(error) {
        if (!error || !error.message) {
          return false;
        }
        const msg = String(error.message).toLowerCase();
        return msg.includes('cancel') || msg.includes('取消');
      }

      function cancelActiveTransfer() {
        const current = activeFileTransfer.value;
        const control = transferControl.value;
        if (!current || current.status !== 'sending' || !control) {
          return;
        }

        control.cancelled = true;
        if (control.target && typeof control.target.cancelTransfer === 'function') {
          try {
            control.target.cancelTransfer();
          } catch (error) {
            console.warn('cancel transfer failed:', error);
          }
        }

        activeFileTransfer.value = {
          ...current,
          status: 'cancelled',
          speedText: '已取消',
          cancellable: false
        };
        chatStore.showToast({ type: 'warning', message: `已取消发送给 ${current.targetName}` });
        setTimeout(() => {
          if (activeFileTransfer.value && activeFileTransfer.value.status === 'cancelled') {
            activeFileTransfer.value = null;
          }
        }, 1200);
      }

      async function handleFileUpload(file) {
        const targetUsers = getAvailableFileTargets();
        if (targetUsers.length === 0) {
          chatStore.showToast({ type: 'warning', message: '没有可用的接收用户' });
          return;
        }
        if (fileSendMode.value === 'select' && targetUsers.length > 1) {
          pendingUploadFile.value = file;
          selectableFileTargets.value = targetUsers.map(user => ({
            id: user.id,
            displayName: user.displayName || user.nickname || user.id,
            statusText: user.statusText || '已连接'
          }));
          selectedFileTargetIds.value = [];
          showFileTargetModal.value = true;
          return;
        }
        await sendFileBatch(targetUsers, file);
      }

      async function confirmSelectedFileTargets() {
        if (!pendingUploadFile.value) {
          chatStore.showToast({ type: 'warning', message: '未找到待发送文件' });
          return;
        }
        if (selectedFileTargetIds.value.length === 0) {
          chatStore.showToast({ type: 'warning', message: '请至少选择一个接收用户' });
          return;
        }
        const selectedIdSet = new Set(selectedFileTargetIds.value);
        const selectedTargets = getAvailableFileTargets().filter(user => selectedIdSet.has(user.id));
        if (selectedTargets.length === 0) {
          chatStore.showToast({ type: 'warning', message: '所选用户当前不可发送，请重试' });
          return;
        }
        const file = pendingUploadFile.value;
        clearFileTargetSelection();
        await sendFileBatch(selectedTargets, file);
      }

      async function sendFileToUser(user, file) {
        const target = unwrapUser(user);
        const displayName = target.nickname || target.id;
        const totalBytes = file.size || 0;
        const transferStartAt = Date.now();
        let lastSampleAt = transferStartAt;
        let lastSampleSent = 0;
        let smoothBps = 0;
        transferControl.value = { target, cancelled: false };
        activeFileTransfer.value = {
          fileName: file.name,
          targetName: displayName,
          progress: 0,
          sentText: formatBytes(0),
          totalText: formatBytes(totalBytes),
          speedText: formatSpeed(0),
          cancellable: true,
          status: 'sending'
        };
        try {
          const fileInfo = { name: file.name, size: file.size };
          await target.sendFile(fileInfo, file, (sent, total) => {
            if (!activeFileTransfer.value || transferControl.value?.cancelled) {
              return;
            }
            const now = Date.now();
            const elapsed = Math.max(1, now - lastSampleAt);
            const sentDelta = Math.max(0, sent - lastSampleSent);
            const instantBps = (sentDelta * 1000) / elapsed;
            smoothBps = smoothBps <= 0 ? instantBps : (smoothBps * 0.7 + instantBps * 0.3);
            lastSampleAt = now;
            lastSampleSent = sent;

            const safeTotal = total || totalBytes || 1;
            const percent = Math.max(0, Math.min(100, Math.round((sent / safeTotal) * 100)));
            activeFileTransfer.value = {
              fileName: file.name,
              targetName: displayName,
              progress: percent,
              sentText: formatBytes(sent),
              totalText: formatBytes(total || totalBytes),
              speedText: formatSpeed(smoothBps),
              cancellable: true,
              status: 'sending'
            };
          });
          if (transferControl.value?.cancelled) {
            transferControl.value = null;
            return 'cancelled';
          }
          activeFileTransfer.value = {
            fileName: file.name,
            targetName: displayName,
            progress: 100,
            sentText: formatBytes(totalBytes),
            totalText: formatBytes(totalBytes),
            speedText: formatSpeed(smoothBps),
            cancellable: false,
            status: 'success'
          };
          chatStore.showToast({ type: 'success', message: `文件已发送给 ${displayName}` });
          setTimeout(() => {
            if (activeFileTransfer.value && activeFileTransfer.value.targetName === displayName) {
              activeFileTransfer.value = null;
            }
          }, 1200);
          transferControl.value = null;
          return 'success';
        } catch (error) {
          const cancelled = transferControl.value?.cancelled || isCancelError(error);
          transferControl.value = null;
          if (cancelled) {
            if (!activeFileTransfer.value || activeFileTransfer.value.status !== 'cancelled') {
              activeFileTransfer.value = {
                fileName: file.name,
                targetName: displayName,
                progress: 0,
                sentText: formatBytes(0),
                totalText: formatBytes(totalBytes),
                speedText: '已取消',
                cancellable: false,
                status: 'cancelled'
              };
            }
            setTimeout(() => {
              if (activeFileTransfer.value && activeFileTransfer.value.targetName === displayName) {
                activeFileTransfer.value = null;
              }
            }, 1200);
            return 'cancelled';
          }
          const reason = error && error.message ? error.message : '未知错误';
          activeFileTransfer.value = {
            fileName: file.name,
            targetName: displayName,
            progress: 0,
            sentText: formatBytes(0),
            totalText: formatBytes(totalBytes),
            speedText: formatSpeed(0),
            cancellable: false,
            status: 'failed'
          };
          chatStore.showToast({ type: 'error', message: `发送给 ${displayName} 失败：${reason}` });
          setTimeout(() => {
            if (activeFileTransfer.value && activeFileTransfer.value.targetName === displayName) {
              activeFileTransfer.value = null;
            }
          }, 2000);
          return 'failed';
        }
      }

      function healthEmoji(status) {
        if (status === 'up') {
          return '🟢';
        }
        if (status === 'warn') {
          return '🟡';
        }
        if (status === 'down') {
          return '🔴';
        }
        return '⚪';
      }

      function healthClass(status) {
        if (status === 'up') {
          return 'up';
        }
        if (status === 'warn') {
          return 'warn';
        }
        if (status === 'down') {
          return 'down';
        }
        return 'unknown';
      }

      function healthLabel(status) {
        if (status === 'up') {
          return '正常';
        }
        if (status === 'warn') {
          return '可用/待验证';
        }
        if (status === 'down') {
          return '不可用';
        }
        return '未检测';
      }

      function getNetworkHealthDetail(kind, status, mode, connectedPeerCountValue) {
        const peers = Number(connectedPeerCountValue) || 0;
        const hasPeers = peers > 0;
        if (kind === 'lanDirect') {
          if (status === 'up') {
            return mode === 'lan'
              ? '已检测到同网段 host-host 直连，通常延迟最低。'
              : '当前会话中存在同网段直连路径。';
          }
          if (!hasPeers) {
            return '暂无已连接对端，建立连接后才会更新结果。';
          }
          if (mode === 'lan') {
            return '当前未命中局域网直连，可能不在同网段或被网卡筛选限制。';
          }
          return '当前连接未走局域网直连（在公网房间属于常见情况）。';
        }
        if (kind === 'natTraversal') {
          if (status === 'up') {
            return mode === 'public'
              ? '已通过 NAT 穿透建立 P2P，公网房间主要依赖此路径。'
              : '当前连接已出现 NAT 穿透路径。';
          }
          if (!hasPeers) {
            return '暂无已连接对端，建立连接后才会更新结果。';
          }
          if (mode === 'public') {
            return '未检测到 NAT 穿透，通常与双方 NAT/防火墙策略有关。';
          }
          return '当前连接未使用 NAT 穿透。';
        }
        if (kind === 'relayAvailable') {
          if (mode === 'lan' || mode === 'public') {
            if (status === 'up') {
              return '当前路径出现中继流量。';
            }
            return '当前模式不启用中继兜底，连不上会直接失败。';
          }
          if (status === 'up') {
            return '当前已命中 TURN 中继链路。';
          }
          if (status === 'warn') {
            return '已配置 TURN，但当前尚未实际走中继。';
          }
          if (!hasPeers) {
            return '暂无已连接对端，建立连接后才会更新结果。';
          }
          return '当前未检测到 TURN 中继路径。';
        }
        return '等待检测数据。';
      }

      function formatClock(date) {
        const h = date.getHours().toString().padStart(2, '0');
        const m = date.getMinutes().toString().padStart(2, '0');
        const s = date.getSeconds().toString().padStart(2, '0');
        return `${h}:${m}:${s}`;
      }

      function formatBytes(bytes) {
        const value = Math.max(0, Number(bytes) || 0);
        if (value >= 1024 * 1024 * 1024) {
          return `${(value / (1024 * 1024 * 1024)).toFixed(2)}GB`;
        }
        if (value >= 1024 * 1024) {
          return `${(value / (1024 * 1024)).toFixed(2)}MB`;
        }
        if (value >= 1024) {
          return `${(value / 1024).toFixed(2)}KB`;
        }
        return `${value.toFixed(0)}B`;
      }

      function formatSpeed(bytesPerSecond) {
        const speed = Math.max(0, Number(bytesPerSecond) || 0);
        if (speed >= 1024 * 1024 * 1024) {
          return `${(speed / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
        }
        if (speed >= 1024 * 1024) {
          return `${(speed / (1024 * 1024)).toFixed(2)} MB/s`;
        }
        if (speed >= 1024) {
          return `${(speed / 1024).toFixed(2)} KB/s`;
        }
        return `${speed.toFixed(0)} B/s`;
      }

      function createTimestampToken() {
        const now = new Date();
        const pad = (value) => String(value).padStart(2, '0');
        return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      }

      function isImageFile(file) {
        if (!file) {
          return false;
        }
        return /^image\//i.test(file.type || '') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name || '');
      }

      function revokeAnnotationSourceUrl() {
        const url = annotationSourceUrl.value;
        if (url && url.startsWith('blob:')) {
          URL.revokeObjectURL(url);
        }
        annotationSourceUrl.value = '';
      }

      function resetAnnotationEditorState(revokeUrl = true) {
        annotationBaseImage.value = null;
        annotationSourceName.value = '';
        annotationAnnotations.value = [];
        annotationDraft.value = null;
        annotationPointerStart.value = null;
        annotationDrawing.value = false;
        annotationTextEditor.value = null;
        annotationTextValue.value = '';
        annotationTextComposing.value = false;
        annotationZoom.value = 1;
        annotationTool.value = 'rect';
        annotationColor.value = annotationColorOptions[0];
        if (revokeUrl) {
          revokeAnnotationSourceUrl();
        }
        const canvas = annotationCanvasRef.value;
        if (canvas) {
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
          }
        }
      }

      function closeAnnotationModal() {
        showAnnotationModal.value = false;
        resetAnnotationEditorState(true);
      }

      function getAnnotationCanvasSize() {
        const base = annotationBaseImage.value;
        if (!base) {
          return { width: 0, height: 0 };
        }
        return {
          width: base.naturalWidth || base.videoWidth || base.width || 0,
          height: base.naturalHeight || base.videoHeight || base.height || 0
        };
      }

      function clampAnnotationZoom(value) {
        return Math.max(0.25, Math.min(4, Number(value) || 1));
      }

      function fitAnnotationToViewport() {
        const wrap = annotationCanvasWrapRef.value;
        const size = getAnnotationCanvasSize();
        if (!wrap || !size.width || !size.height) {
          annotationZoom.value = 1;
          return;
        }
        const availableWidth = Math.max(200, wrap.clientWidth - 24);
        const availableHeight = Math.max(180, wrap.clientHeight - 24);
        const fitScale = Math.min(availableWidth / size.width, availableHeight / size.height, 1);
        annotationZoom.value = clampAnnotationZoom(fitScale || 1);
      }

      function setAnnotationZoom(nextZoom) {
        annotationZoom.value = clampAnnotationZoom(nextZoom);
      }

      function zoomAnnotationIn() {
        setAnnotationZoom(annotationZoom.value + 0.25);
      }

      function zoomAnnotationOut() {
        setAnnotationZoom(annotationZoom.value - 0.25);
      }

      function resetAnnotationZoom() {
        setAnnotationZoom(1);
      }

      function drawArrow(ctx, annotation) {
        const headLength = Math.max(12, annotation.lineWidth * 4);
        const angle = Math.atan2(annotation.y2 - annotation.y1, annotation.x2 - annotation.x1);
        ctx.strokeStyle = annotation.color;
        ctx.fillStyle = annotation.color;
        ctx.lineWidth = annotation.lineWidth;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(annotation.x1, annotation.y1);
        ctx.lineTo(annotation.x2, annotation.y2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(annotation.x2, annotation.y2);
        ctx.lineTo(
          annotation.x2 - headLength * Math.cos(angle - Math.PI / 6),
          annotation.y2 - headLength * Math.sin(angle - Math.PI / 6)
        );
        ctx.lineTo(
          annotation.x2 - headLength * Math.cos(angle + Math.PI / 6),
          annotation.y2 - headLength * Math.sin(angle + Math.PI / 6)
        );
        ctx.closePath();
        ctx.fill();
      }

      function drawTextAnnotation(ctx, annotation) {
        const lines = String(annotation.text || '').split(/\r?\n/).filter(Boolean);
        if (lines.length === 0) {
          return;
        }
        ctx.fillStyle = annotation.color;
        ctx.font = `${annotation.fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.textBaseline = 'top';
        lines.forEach((line, index) => {
          ctx.fillText(line, annotation.x, annotation.y + index * (annotation.fontSize + 6));
        });
      }

      function drawAnnotation(ctx, annotation) {
        if (!annotation) {
          return;
        }
        if (annotation.type === 'rect') {
          ctx.strokeStyle = annotation.color;
          ctx.lineWidth = annotation.lineWidth;
          ctx.lineJoin = 'round';
          ctx.strokeRect(annotation.x, annotation.y, annotation.width, annotation.height);
          return;
        }
        if (annotation.type === 'arrow') {
          drawArrow(ctx, annotation);
          return;
        }
        if (annotation.type === 'text') {
          drawTextAnnotation(ctx, annotation);
        }
      }

      function renderAnnotationCanvas() {
        const canvas = annotationCanvasRef.value;
        const base = annotationBaseImage.value;
        if (!canvas || !base) {
          return;
        }
        const { width, height } = getAnnotationCanvasSize();
        if (!width || !height) {
          return;
        }
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          return;
        }
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(base, 0, 0, width, height);
        annotationAnnotations.value.forEach((item) => drawAnnotation(ctx, item));
        drawAnnotation(ctx, annotationDraft.value);
      }

      function focusAnnotationTextInput() {
        nextTick(() => {
          const input = annotationTextInputRef.value;
          if (!input) {
            return;
          }
          input.focus();
          const length = input.value.length;
          input.setSelectionRange(length, length);
          resizeAnnotationTextEditor();
        });
      }

      function resizeAnnotationTextEditor() {
        nextTick(() => {
          const input = annotationTextInputRef.value;
          if (!input) {
            return;
          }
          input.style.height = 'auto';
          input.style.height = `${Math.max(input.scrollHeight, 32)}px`;
        });
      }

      async function openAnnotationEditorFromFile(file) {
        if (!isImageFile(file)) {
          throw new Error('仅支持编辑图片');
        }
        const objectUrl = URL.createObjectURL(file);
        try {
          const image = await loadImageElement(objectUrl);
          resetAnnotationEditorState(true);
          annotationBaseImage.value = image;
          annotationSourceUrl.value = objectUrl;
          annotationSourceName.value = file.name || `image-${createTimestampToken()}.png`;
          showAnnotationModal.value = true;
          await nextTick();
          fitAnnotationToViewport();
          renderAnnotationCanvas();
        } catch (error) {
          URL.revokeObjectURL(objectUrl);
          throw error;
        }
      }

      function getAnnotationCanvasPoint(event) {
        const canvas = annotationCanvasRef.value;
        if (!canvas) {
          return null;
        }
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          return null;
        }
        return {
          x: (event.clientX - rect.left) * (canvas.width / rect.width),
          y: (event.clientY - rect.top) * (canvas.height / rect.height)
        };
      }

      function buildDraftAnnotation(start, end) {
        if (!start || !end) {
          return null;
        }
        const lineWidth = 4;
        if (annotationTool.value === 'rect') {
          return {
            type: 'rect',
            x: Math.min(start.x, end.x),
            y: Math.min(start.y, end.y),
            width: Math.abs(end.x - start.x),
            height: Math.abs(end.y - start.y),
            color: annotationColor.value,
            lineWidth
          };
        }
        if (annotationTool.value === 'arrow') {
          return {
            type: 'arrow',
            x1: start.x,
            y1: start.y,
            x2: end.x,
            y2: end.y,
            color: annotationColor.value,
            lineWidth
          };
        }
        return null;
      }

      function isAnnotationTooSmall(annotation) {
        if (!annotation) {
          return true;
        }
        if (annotation.type === 'rect') {
          return annotation.width < 8 || annotation.height < 8;
        }
        if (annotation.type === 'arrow') {
          return Math.hypot(annotation.x2 - annotation.x1, annotation.y2 - annotation.y1) < 12;
        }
        return false;
      }

      function openInlineTextEditor(point) {
        if (!point) {
          return;
        }
        if (annotationTextEditor.value) {
          commitAnnotationText();
        }
        const { width } = getAnnotationCanvasSize();
        annotationTextEditor.value = {
          x: point.x,
          y: point.y,
          color: annotationColor.value,
          fontSize: Math.max(22, Math.round((width || 1000) / 28))
        };
        annotationTextValue.value = '';
        focusAnnotationTextInput();
      }

      function commitAnnotationText() {
        const editor = annotationTextEditor.value;
        const text = String(annotationTextValue.value || '').trim();
        annotationTextEditor.value = null;
        annotationTextValue.value = '';
        if (!editor || !text) {
          return;
        }
        annotationAnnotations.value = annotationAnnotations.value.concat({
          type: 'text',
          x: editor.x,
          y: editor.y,
          text,
          color: editor.color,
          fontSize: editor.fontSize
        });
        renderAnnotationCanvas();
      }

      function cancelAnnotationText() {
        annotationTextEditor.value = null;
        annotationTextValue.value = '';
        annotationTextComposing.value = false;
      }

      function handleAnnotationTextCompositionStart() {
        annotationTextComposing.value = true;
      }

      function handleAnnotationTextCompositionEnd() {
        annotationTextComposing.value = false;
      }

      function handleAnnotationTextKeydown(event) {
        if (!event) {
          return;
        }
        if (annotationTextComposing.value || event.isComposing) {
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelAnnotationText();
          return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          commitAnnotationText();
        }
      }

      function handleAnnotationPointerDown(event) {
        if (!annotationHasBaseImage.value) {
          return;
        }
        const point = getAnnotationCanvasPoint(event);
        if (!point) {
          return;
        }
        if (annotationTool.value === 'text') {
          openInlineTextEditor(point);
          return;
        }
        if (annotationTextEditor.value) {
          commitAnnotationText();
        }
        annotationPointerStart.value = point;
        annotationDraft.value = buildDraftAnnotation(point, point);
        annotationDrawing.value = true;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        renderAnnotationCanvas();
      }

      function handleAnnotationPointerMove(event) {
        if (!annotationDrawing.value || !annotationPointerStart.value) {
          return;
        }
        const point = getAnnotationCanvasPoint(event);
        if (!point) {
          return;
        }
        annotationDraft.value = buildDraftAnnotation(annotationPointerStart.value, point);
        renderAnnotationCanvas();
      }

      function handleAnnotationPointerUp(event) {
        if (!annotationDrawing.value) {
          return;
        }
        event.currentTarget.releasePointerCapture?.(event.pointerId);
        annotationDrawing.value = false;
        const finalDraft = annotationDraft.value;
        annotationPointerStart.value = null;
        annotationDraft.value = null;
        if (!isAnnotationTooSmall(finalDraft)) {
          annotationAnnotations.value = annotationAnnotations.value.concat(finalDraft);
        }
        renderAnnotationCanvas();
      }

      function undoAnnotation() {
        if (!annotationAnnotations.value.length) {
          return;
        }
        annotationAnnotations.value = annotationAnnotations.value.slice(0, -1);
        renderAnnotationCanvas();
      }

      function clearAnnotations() {
        annotationAnnotations.value = [];
        annotationDraft.value = null;
        cancelAnnotationText();
        renderAnnotationCanvas();
      }

      function canvasToBlob(canvas, type = 'image/png') {
        return new Promise((resolve, reject) => {
          canvas.toBlob((blob) => {
            if (!blob) {
              reject(new Error('导出图片失败'));
              return;
            }
            resolve(blob);
          }, type);
        });
      }

      async function createAnnotatedImageBlob() {
        const canvas = annotationCanvasRef.value;
        if (!canvas) {
          throw new Error('未找到标注画布');
        }
        return canvasToBlob(canvas, 'image/png');
      }

      function getAnnotatedFileName() {
        const baseName = annotationSourceName.value || `image-${createTimestampToken()}.png`;
        return `${baseName.replace(/\.[^.]+$/, '')}-edited.png`;
      }

      async function copyAnnotatedImage() {
        if (!(navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof window.ClipboardItem === 'function')) {
          chatStore.showToast({ type: 'warning', message: '当前浏览器不支持直接复制图片' });
          return;
        }
        try {
          if (annotationTextEditor.value) {
            commitAnnotationText();
          }
          const blob = await createAnnotatedImageBlob();
          await navigator.clipboard.write([
            new window.ClipboardItem({
              'image/png': blob
            })
          ]);
          chatStore.showToast({ type: 'success', message: '标注图片已复制' });
        } catch (error) {
          chatStore.showToast({ type: 'warning', message: error && error.message ? error.message : '复制图片失败' });
        }
      }

      async function sendAnnotatedImage() {
        if (!annotationHasBaseImage.value) {
          return;
        }
        if (getAvailableFileTargets().length === 0) {
          chatStore.showToast({ type: 'warning', message: '没有可用的接收用户' });
          return;
        }
        try {
          if (annotationTextEditor.value) {
            commitAnnotationText();
          }
          const blob = await createAnnotatedImageBlob();
          const file = new File([blob], getAnnotatedFileName(), {
            type: 'image/png',
            lastModified: Date.now()
          });
          showAnnotationModal.value = false;
          resetAnnotationEditorState(true);
          await handleFileUpload(file);
        } catch (error) {
          chatStore.showToast({ type: 'error', message: error && error.message ? error.message : '发送标注图片失败' });
        }
      }

      async function captureScreenshot() {
        if (capturingScreenshot.value) {
          return;
        }
        if (!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function')) {
          chatStore.showToast({ type: 'warning', message: '当前浏览器不支持截图，请使用最新 Chrome / Edge / Safari' });
          return;
        }
        let stream = null;
        capturingScreenshot.value = true;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: false
          });
          const video = document.createElement('video');
          video.srcObject = stream;
          video.muted = true;
          video.playsInline = true;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('截图初始化超时')), 5000);
            video.onloadedmetadata = () => {
              clearTimeout(timer);
              resolve();
            };
            video.onerror = () => {
              clearTimeout(timer);
              reject(new Error('截图初始化失败'));
            };
          });
          try {
            await video.play();
          } catch (error) {
          }
          const captureCanvas = document.createElement('canvas');
          captureCanvas.width = video.videoWidth || 1280;
          captureCanvas.height = video.videoHeight || 720;
          const ctx = captureCanvas.getContext('2d');
          if (!ctx) {
            throw new Error('无法创建截图画布');
          }
          ctx.drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);
          const blob = await canvasToBlob(captureCanvas, 'image/png');
          const file = new File([blob], `screenshot-${createTimestampToken()}.png`, {
            type: 'image/png',
            lastModified: Date.now()
          });
          await openAnnotationEditorFromFile(file);
        } catch (error) {
          const name = error && error.name ? error.name : '';
          if (name === 'NotAllowedError' || name === 'AbortError') {
            chatStore.showToast({ type: 'info', message: '截图已取消' });
          } else {
            chatStore.showToast({ type: 'error', message: error && error.message ? error.message : '截图失败' });
          }
        } finally {
          if (stream) {
            stream.getTracks().forEach((track) => track.stop());
          }
          capturingScreenshot.value = false;
        }
      }

      function handleGlobalKeydown(event) {
        if (!event) {
          return;
        }
        if (showAnnotationModal.value && annotationTextEditor.value && (annotationTextComposing.value || event.isComposing)) {
          return;
        }
        if (showAnnotationModal.value && annotationTextEditor.value && event.key === 'Escape') {
          event.preventDefault();
          cancelAnnotationText();
          return;
        }
        if (event.key === 'Escape' && showAnnotationModal.value) {
          event.preventDefault();
          closeAnnotationModal();
          return;
        }
        const key = String(event.key || '').toLowerCase();
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && key === 's') {
          event.preventDefault();
          captureScreenshot();
        }
      }

      async function manualSpeedTest() {
        if (manualSpeedTesting.value) {
          return;
        }
        if (connectedPeerCount.value <= 0) {
          chatStore.showToast({ type: 'warning', message: '当前没有已连接对端，无法测速' });
          return;
        }
        manualSpeedTesting.value = true;
        try {
          await userStore.runManualSpeedTest(3, 800);
          lastManualSpeedTestAt.value = formatClock(new Date());
          chatStore.showToast({ type: 'info', message: '已完成一次手动测速（最近约2秒样本）' });
        } finally {
          manualSpeedTesting.value = false;
        }
      }

      function toggleNetworkPanel() {
        if (showAnnotationModal.value) {
          showNetworkPanel.value = false;
          return;
        }
        showNetworkPanel.value = !showNetworkPanel.value;
      }

      function resolveShareDefaultHost() {
        const currentHost = window.location.hostname || '';
        if (currentMode.value === 'lan' && detectedLocalIps.value.length > 0) {
          return detectedLocalIps.value[0];
        }
        if (currentHost) {
          return currentHost;
        }
        return detectedLocalIps.value[0] || '';
      }

      function formatHostWithPort(host) {
        const safeHost = (host || '').trim();
        if (!safeHost) {
          return '';
        }
        const hasPort = /:\d+$/.test(safeHost);
        const isIPv6 = safeHost.includes(':') && !hasPort && !safeHost.startsWith('[');
        const normalizedHost = isIPv6 ? `[${safeHost}]` : safeHost;
        if (hasPort || !window.location.port) {
          return normalizedHost;
        }
        return `${normalizedHost}:${window.location.port}`;
      }

      function buildShareUrlByHost(host) {
        const hostWithPort = formatHostWithPort(host);
        const path = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        return `${window.location.protocol}//${hostWithPort}${path}`;
      }

      function generateQrDataUrl(text) {
        return new Promise((resolve, reject) => {
          const qrLib = window.QRCode;
          if (!qrLib) {
            reject(new Error('二维码组件未加载'));
            return;
          }

          if (typeof qrLib.toDataURL === 'function') {
            qrLib.toDataURL(text, {
              margin: 1,
              width: 320,
              errorCorrectionLevel: 'M'
            }, (error, url) => {
              if (error) {
                reject(error);
                return;
              }
              resolve(url);
            });
            return;
          }

          if (typeof qrLib === 'function') {
            const mount = document.createElement('div');
            mount.style.position = 'fixed';
            mount.style.left = '-9999px';
            mount.style.top = '-9999px';
            document.body.appendChild(mount);

            const cleanup = () => {
              if (mount.parentNode) {
                mount.parentNode.removeChild(mount);
              }
            };

            try {
              const level = qrLib.CorrectLevel ? qrLib.CorrectLevel.M : undefined;
              new qrLib(mount, {
                text,
                width: 320,
                height: 320,
                correctLevel: level
              });
            } catch (error) {
              cleanup();
              reject(error);
              return;
            }

            let retries = 0;
            const resolveWhenReady = () => {
              const canvas = mount.querySelector('canvas');
              if (canvas && typeof canvas.toDataURL === 'function') {
                const url = canvas.toDataURL('image/png');
                cleanup();
                resolve(url);
                return;
              }
              const image = mount.querySelector('img');
              if (image && image.src) {
                const url = image.src;
                cleanup();
                resolve(url);
                return;
              }

              retries += 1;
              if (retries > 30) {
                cleanup();
                reject(new Error('二维码渲染超时'));
                return;
              }
              setTimeout(resolveWhenReady, 30);
            };
            setTimeout(resolveWhenReady, 10);
            return;
          }

          reject(new Error('二维码组件未加载'));
        });
      }

      async function refreshShareQr() {
        if (!selectedShareHost.value) {
          selectedShareHost.value = resolveShareDefaultHost();
        }
        if (!selectedShareHost.value) {
          chatStore.showToast({ type: 'warning', message: '未检测到可用主机地址' });
          return;
        }
        shareQrLoading.value = true;
        try {
          const nextUrl = buildShareUrlByHost(selectedShareHost.value);
          shareUrl.value = nextUrl;
          shareQrDataUrl.value = await generateQrDataUrl(nextUrl);
        } catch (error) {
          const reason = error && error.message ? error.message : '生成二维码失败';
          chatStore.showToast({ type: 'error', message: reason });
        } finally {
          shareQrLoading.value = false;
        }
      }

      async function openShareModal() {
        if (!detectedLocalIps.value.length) {
          await refreshNetworkOptions();
        }
        selectedShareHost.value = resolveShareDefaultHost();
        showShareModal.value = true;
        await refreshShareQr();
      }

      function closeShareModal() {
        showShareModal.value = false;
      }

      function openConnectionHintModal() {
        showConnectionHintModal.value = true;
      }

      function closeConnectionHintModal() {
        showConnectionHintModal.value = false;
      }

      async function copyShareUrl() {
        if (!shareUrl.value) {
          return;
        }
        try {
          await navigator.clipboard.writeText(shareUrl.value);
          chatStore.showToast({ type: 'success', message: '链接已复制' });
        } catch (error) {
          chatStore.showToast({ type: 'warning', message: '复制失败，请手动复制' });
        }
      }

      function saveNickname() {
        if (!nicknameInput.value.trim()) {
          chatStore.showToast({ type: 'warning', message: '请输入昵称' });
          return;
        }
        appStore.nickname = nicknameInput.value.trim();
        document.cookie = `nickname=${encodeURIComponent(appStore.nickname)}; max-age=31536000; path=/`;
        if (appStore.signalingServer && appStore.signalingServer.readyState === WebSocket.OPEN) {
          appStore.signalingServer.send(JSON.stringify({
            uid: userStore.me.id,
            targetId: userStore.me.id,
            type: '9004',
            data: { nickname: appStore.nickname }
          }));
        }
        appStore.showNicknameModal = false;
        appStore.saveSession();
        chatStore.showToast({ type: 'success', message: '昵称已保存' });
      }

      function submitPassword() {
        if (!passwordInput.value) {
          chatStore.showToast({ type: 'warning', message: '请输入密码' });
          return;
        }
        appStore.roomPassword = core.MD5(passwordInput.value);
        appStore.currentMode = 'private';
        appStore.showPasswordModal = false;
        appStore.connectWebSocket();
      }

      function saveAdvancedOptions() {
        if (useManualAdvanced.value) {
          const normalizedManualLanKey = core.normalizeLanKey(manualLanKeyInput.value || '');
          if (manualLanKeyInput.value && !normalizedManualLanKey) {
            chatStore.showToast({ type: 'warning', message: '手动 LAN 分组键仅支持字母数字 . _ -' });
            return;
          }
          const normalizedCandidatePrefix = (manualCandidatePrefixInput.value || '').trim();
          const hostOnly = Boolean(manualHostCandidatesOnlyInput.value);
          rememberManualAdvancedInput({
            lanKey: normalizedManualLanKey,
            candidatePrefix: normalizedCandidatePrefix,
            hostCandidatesOnly: hostOnly
          });
          appStore.applyAdvancedOptions({
            lanKey: normalizedManualLanKey,
            candidatePrefix: normalizedCandidatePrefix,
            hostCandidatesOnly: hostOnly
          });
        } else {
          const selected = networkOptions.value.find(option => option.id === selectedNetworkOption.value) || networkOptions.value[0];
          const useScopedNetwork = selected && selected.id !== 'auto';
          appStore.applyAdvancedOptions({
            lanKey: useScopedNetwork ? selected.lanKey : '',
            candidatePrefix: useScopedNetwork ? selected.prefix : '',
            hostCandidatesOnly: useScopedNetwork
          });
        }
        appStore.showAdvancedModal = false;
        if (appStore.currentMode === 'lan') {
          appStore.disconnectSignaling(true);
          appStore.connectWebSocket();
          appStore.updateHashState();
          appStore.saveSession();
        }
        chatStore.showToast({ type: 'success', message: '网络选项已保存' });
      }

      function previewImage(url, name) {
        const previewWindow = window.open('', '_blank');
        if (!previewWindow) {
          return;
        }
        previewWindow.document.write(`
          <html>
            <head>
              <title>${name}</title>
              <style>
                body{margin:0;padding:20px;background:#0f172a;display:flex;justify-content:center;align-items:center;min-height:100vh;}
                img{max-width:100%;max-height:90vh;object-fit:contain;border-radius:8px;}
              </style>
            </head>
            <body><img src="${url}" alt="${name}" /></body>
          </html>
        `);
        previewWindow.document.close();
      }

      function clearHistory() {
        if (confirm('确定要清除所有历史记录吗？')) {
          chatStore.clearHistory();
        }
      }

      function removeToast(id) {
        chatStore.removeToast(id);
      }

      return {
        messageInput,
        nicknameInput,
        passwordInput,
        newRoomName,
        networkOptions,
        detectedLocalIps,
        selectedNetworkOption,
        detectingNetworkOptions,
        useManualAdvanced,
        manualLanKeyInput,
        manualCandidatePrefixInput,
        manualHostCandidatesOnlyInput,
        manualLanKeyHistory,
        manualCandidatePrefixHistory,
        showPublicRoomManager,
        showNetworkPanel,
        showShareModal,
        showConnectionHintModal,
        selectedShareHost,
        shareHostOptions,
        shareUrl,
        shareQrDataUrl,
        shareQrLoading,
        showAnnotationModal,
        annotationCanvasRef,
        annotationTextInputRef,
        annotationTool,
        annotationColor,
        annotationColorOptions,
        annotationCanUndo,
        annotationHasBaseImage,
        annotationZoomText,
        annotationStageStyle,
        annotationCanvasStyle,
        annotationTextEditor,
        annotationTextAnchorStyle,
        annotationTextValue,
        annotationTextEditorStyle,
        capturingScreenshot,
        isWeChatBrowser,
        isQQBrowser,
        isEmbeddedMobileBrowser,
        embeddedBrowserWarnText,
        manualSpeedTesting,
        lastManualSpeedTestAt,
        networkWidgetRef,
        messagesContainer,
        annotationCanvasWrapRef,
        fileInput,
        fileSendMode,
        showFileTargetModal,
        selectableFileTargets,
        selectedFileTargetIds,
        selectedFileTargetCount,
        selectableFileTargetCount,
        allFileTargetsSelected,
        pendingUploadFileName,
        activeFileTransfer,
        currentMode,
        connectionStatus,
        connectionStatusClass,
        isReconnecting,
        channelInfoText,
        currentPublicRoomId,
        showNicknameModal,
        showPasswordModal,
        showAdvancedModal,
        messages,
        isDragging,
        toasts,
        users,
        publicRooms,
        isLoadingRooms,
        roomHintText,
        connectedUsersCount,
        networkHealth,
        currentModeLabel,
        connectedPeerCount,
        speedTestDescription,
        networkDiagnosticItems,
        switchMode,
        reconnect,
        loadPublicRooms,
        createAndJoinRoom,
        joinRoom,
        togglePublicRoomManager,
        sendMessage,
        captureScreenshot,
        handleMessagePaste,
        copyMessage,
        copiedMessageId,
        handleAnnotationPointerDown,
        handleAnnotationPointerMove,
        handleAnnotationPointerUp,
        handleAnnotationTextKeydown,
        handleAnnotationTextCompositionStart,
        handleAnnotationTextCompositionEnd,
        resizeAnnotationTextEditor,
        undoAnnotation,
        clearAnnotations,
        closeAnnotationModal,
        copyAnnotatedImage,
        sendAnnotatedImage,
        commitAnnotationText,
        cancelAnnotationText,
        zoomAnnotationIn,
        zoomAnnotationOut,
        resetAnnotationZoom,
        fitAnnotationToViewport,
        selectFile,
        handleFileSelect,
        cancelFileTargetSelection,
        toggleSelectAllFileTargets,
        confirmSelectedFileTargets,
        cancelActiveTransfer,
        saveNickname,
        submitPassword,
        saveAdvancedOptions,
        refreshNetworkOptions,
        healthEmoji,
        healthLabel,
        healthClass,
        manualSpeedTest,
        toggleNetworkPanel,
        openShareModal,
        closeShareModal,
        openConnectionHintModal,
        closeConnectionHintModal,
        refreshShareQr,
        copyShareUrl,
        previewImage,
        clearHistory,
        removeToast
      };
    }
  });

  app.use(pinia);
  app.mount('#app');
})(window);
