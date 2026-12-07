# 发布到 GitHub：配置身份 → 添加 SSH 公钥 → 建仓库 → 推送 → 开 Pages
# 用法: pwsh -File tools/publish.ps1 [-RepoName minicpm-v-webchat] [-Private]
param(
  [string]$RepoName = 'minicpm-v-webchat',
  [switch]$Private
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $repoRoot

function Info($m) { Write-Host "==> $m" -ForegroundColor Cyan }

# 1. 检查登录
$login = gh api user --jq .login 2>$null
if (-not $login) { throw '尚未登录 GitHub，请先运行: gh auth login --web --git-protocol ssh' }
$name = gh api user --jq .name 2>$null
if ([string]::IsNullOrWhiteSpace($name)) { $name = $login }
$email = gh api user --jq '.email // empty' 2>$null
if ([string]::IsNullOrWhiteSpace($email)) { $email = "$login@users.noreply.github.com" }
Info "账号: $login <$email>"

# 2. git 身份
git config user.name $name
git config user.email $email

# 3. SSH 公钥
$pubPath = Join-Path $HOME '.ssh/id_ed25519.pub'
if (Test-Path $pubPath) {
  $pub = (Get-Content $pubPath -Raw).Trim()
  $existing = gh ssh-key list 2>$null
  if ($existing -notmatch [regex]::Escape($pub.Split(' ')[1])) {
    Info '上传 SSH 公钥到 GitHub'
    gh ssh-key add $pubPath --title "wllama-$(hostname)" | Out-Null
  } else {
    Info 'SSH 公钥已在 GitHub 上'
  }
} else {
  throw "找不到 $pubPath，请先生成: ssh-keygen -t ed25519 -N `"`" -f `$HOME/.ssh/id_ed25519"
}

# 4. 测试 SSH
Info '测试 SSH 连接'
$sshTest = ssh -o StrictHostKeyChecking=accept-new -T git@github.com 2>&1 | Out-String
Write-Host $sshTest.Trim()

# 5. 建仓库 + 推送
$remote = "git@github.com:$login/$RepoName.git"
$hasRemote = (git remote) -contains 'mine'
if (-not $hasRemote) { git remote add mine $remote }

Info "创建仓库 $login/$RepoName"
$visibility = if ($Private) { '--private' } else { '--public' }
gh repo create "$login/$RepoName" $visibility --description 'MiniCPM-V 4.7 1B 看图对话，纯浏览器推理（wllama / WebGPU）' 2>$null | Out-Null

Info '提交并推送'
git add -A
$staged = git diff --cached --name-only
if ($staged) {
  git commit -m @'
看图对话：MiniCPM-V 4.7 1B 纯浏览器运行

- 升级 wllama 3.6.1 -> 3.13.0：旧版 compat.wasm 只支持 minicpmv4_6，
  加载 4.7 的 mmproj（projector=minicpmv4_7，含 v.tok_embd_sep）会失败
- 新增面向使用者的聊天界面：流式输出、中止生成、图片输入、自动选 WebGPU/CPU
- 新增 serve.mjs：COOP/COEP + Range + /models 自动发现
- 原性能实验台保留为 lab.html
- 实测 WebGPU 下看图首字 0.74s、约 60 tok/s（CPU 单线程 239.8s / 4.7 tok/s）
'@
}
git push -u mine HEAD:main --force-with-lease

# 6. 开启 Pages（从 main 根目录）
Info '开启 GitHub Pages'
try {
  gh api -X POST "repos/$login/$RepoName/pages" -f "source[branch]=main" -f "source[path]=/" | Out-Null
} catch {
  gh api -X PUT "repos/$login/$RepoName/pages" -f "source[branch]=main" -f "source[path]=/" | Out-Null
}

$pages = gh api "repos/$login/$RepoName/pages" --jq .html_url 2>$null
Write-Host ''
Info "完成：$remote"
if ($pages) { Info "在线地址（部署需要 1-2 分钟）：$pages" }
