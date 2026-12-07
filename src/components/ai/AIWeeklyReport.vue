<template>
  <Teleport to="body">
    <div v-show="modelValue" class="modal-overlay" @click.self="close">
      <div class="modal-box modal-lg">
        <div class="modal-header">
          <div style="width:36px;height:36px;background:var(--accent-light);border-radius:9px;display:flex;align-items:center;justify-content:center;color:var(--accent);">
            <FileText :size="18" />
          </div>
          <div class="modal-title">AI 本周周报</div>
          <div class="modal-close" @click="close"><X :size="16" /></div>
        </div>
        <div class="modal-body">
          <div v-if="error" style="text-align:center;padding:20px 0;">
            <div style="color:#ef4444;font-size:13px;margin-bottom:10px;">{{ error }}</div>
            <button class="btn-secondary" @click="startGenerate">重新生成</button>
          </div>

          <div class="report-content" ref="reportEl">
            <div v-if="loading && !content" style="text-align:center;padding:32px 0;">
              <Loader :size="28" class="spin" style="color:var(--accent);margin-bottom:12px;" />
              <div class="report-status" style="color:var(--text-muted);font-size:13px;">{{ notice || '正在生成周报…' }}</div>
            </div>
            <div v-html="renderedContent" v-if="content"></div>
            <span v-if="streaming" class="report-cursor"></span>
          </div>
        </div>
        <div class="modal-footer" v-if="content && !streaming">
          <button class="btn-secondary" @click="copyReport">
            <Copy :size="14" /> 复制
          </button>
          <button class="btn-secondary" @click="startGenerate">
            <RefreshCw :size="14" /> 重新生成
          </button>
          <button class="btn-primary" @click="close">
            <Check :size="14" /> 完成
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { useTaskStore } from '../../stores/taskStore.js'
import { useClaudeAI } from '../../composables/useClaudeAI.js'
import { isThisWeek } from '../../utils/helpers.js'
import { marked } from 'marked'
import { FileText, X, Check, Copy, RefreshCw, Loader } from 'lucide-vue-next'

const props = defineProps({ modelValue: Boolean })
const emit = defineEmits(['update:modelValue'])

const taskStore = useTaskStore()
const { streamWeeklyReport } = useClaudeAI()

const content = ref('')
const streaming = ref(false)
const loading = ref(false)
const error = ref('')
const notice = ref('') // 断流重连时的提示
const reportEl = ref(null)
let cancelStream = null // 当前这条流的 cancel()；同一时刻只允许一条流往 content 里写

// 中止正在进行的请求（以及还没触发的重试），旧流之后不会再回调
function stopStream() {
  if (cancelStream) cancelStream()
  cancelStream = null
}

const renderedContent = computed(() => {
  if (!content.value) return ''
  return marked.parse(content.value)
})

watch(() => props.modelValue, (val) => {
  if (val) {
    startGenerate()
  } else {
    stopStream()
    streaming.value = false
    loading.value = false
  }
})

onBeforeUnmount(stopStream)

function close() {
  stopStream()
  emit('update:modelValue', false)
}

function startGenerate() {
  stopStream() // 重新打开 / 点「重新生成」时，先停掉上一条流
  content.value = ''
  error.value = ''
  notice.value = ''
  streaming.value = true
  loading.value = true

  const weekTasks = taskStore.tasks.filter(t => isThisWeek(t.deadline))
  const allTasks = taskStore.tasks
  const stats = {
    total: weekTasks.length,
    done: weekTasks.filter(t => t.done).length,
    rate: weekTasks.length ? Math.round(weekTasks.filter(t => t.done).length / weekTasks.length * 100) : 0,
    overdue: allTasks.filter(t => !t.done && t.deadline && new Date(t.deadline) < new Date()).length,
  }

  cancelStream = streamWeeklyReport(allTasks, stats, {
    onChunk(chunk) {
      loading.value = false
      content.value += chunk
      nextTick(() => {
        if (reportEl.value) {
          reportEl.value.scrollTop = reportEl.value.scrollHeight
        }
      })
    },
    onRetry() {
      // 重连会让模型重新生成一篇不同的周报，不能接在旧内容后面：先清空，再从头显示
      content.value = ''
      notice.value = '连接中断，正在重新生成…'
      loading.value = true
    },
    onDone() {
      streaming.value = false
      loading.value = false
    },
    onError(msg) {
      error.value = msg
      streaming.value = false
      loading.value = false
    },
  })
}

async function copyReport() {
  try {
    await navigator.clipboard.writeText(content.value)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = content.value
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
  }
}
</script>
