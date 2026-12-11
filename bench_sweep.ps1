# n_ubatch 重复测量：每档重复 N 次，每次都是全新 Chrome + 全新加载模型
$ErrorActionPreference = 'Continue'
$dir = 'D:\ai工作区\wllama\minicpm-v-wllama-test'
$log = "$env:TEMP\nub_sweep.csv"
"NUB,TRIAL,TTFT_S,TOTAL_S" | Out-File -FilePath $log -Encoding utf8

$tiers = @(128, 256, 384, 512, 1024)
$trials = 3

foreach ($n in $tiers) {
  for ($i = 1; $i -le $trials; $i++) {
    $out = & node "$dir\bench_nub.mjs" $n 2>&1 | Out-String
    $m = [regex]::Match($out, '首字\s+([\d.]+)\s*s\s*·\s*总\s+([\d.]+)\s*s')
    if ($m.Success) {
      $ttft = $m.Groups[1].Value
      $total = $m.Groups[2].Value
      "$n,$i,$ttft,$total" | Out-File -FilePath $log -Append -Encoding utf8
      Write-Output "nub=$n trial=$i -> 首字 ${ttft}s 总 ${total}s"
    } else {
      "$n,$i,FAIL,FAIL" | Out-File -FilePath $log -Append -Encoding utf8
      Write-Output "nub=$n trial=$i -> FAILED"
      ($out -split "`n" | Select-String -Pattern 'FAILED|Error' | Select-Object -First 2) -join ' / '
    }
    Start-Sleep -Seconds 2
  }
}

Write-Output "`n===== 汇总 ====="
Import-Csv $log | Where-Object { $_.TTFT_S -ne 'FAIL' } |
  Group-Object NUB | ForEach-Object {
    $vals = $_.Group | ForEach-Object { [double]$_.TTFT_S } | Sort-Object
    $med = $vals[[int]([math]::Floor($vals.Count / 2))]
    "{0,-6} n={1}  min={2:N2}  median={3:N2}  max={4:N2}  [{5}]" -f $_.Name, $vals.Count, $vals[0], $med, $vals[-1], ($vals -join ', ')
  }
