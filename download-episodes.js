const { execSync } = require('child_process');
const https = require('https');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const YT_DLP = path.join(__dirname, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_macos');

let inputLines = [];
let lineIndex = 0;
const isPiped = !process.stdin.isTTY;

function ask(question) {
  return new Promise(resolve => {
    if (isPiped) {
      const answer = inputLines[lineIndex] || '';
      lineIndex++;
      console.log(question + answer);
      resolve(answer.trim());
    } else {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, answer => {
        rl.close();
        resolve(answer.trim());
      });
    }
  });
}

function fetchPage(url, retries = 3) {
  return new Promise((resolve, reject) => {
    const options = {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Referer': 'https://dyrshd.vip/',
      }
    };
    const req = https.get(url, options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.setTimeout(15000, () => {
      req.destroy();
      if (retries > 0) {
        console.log(`请求超时，重试中... (剩余 ${retries} 次)`);
        setTimeout(() => fetchPage(url, retries - 1).then(resolve).catch(reject), 2000);
      } else {
        reject(new Error('请求超时'));
      }
    });
    req.on('error', (err) => {
      if (retries > 0) {
        console.log(`请求失败，重试中... (剩余 ${retries} 次)`);
        setTimeout(() => fetchPage(url, retries - 1).then(resolve).catch(reject), 2000);
      } else {
        reject(err);
      }
    });
  });
}

function parseUrl(input) {
  try {
    const url = new URL(input);
    const id = url.searchParams.get('id');
    const origin = url.searchParams.get('origin');
    const sionId = url.searchParams.get('sion_id');
    if (!id || !origin || !sionId) return null;
    return { id, origin, sionId };
  } catch {
    return null;
  }
}

function parseEpisodeSelection(input, maxEpisode) {
  if (!input || input.toLowerCase() === 'all') return null; // null means all

  const selected = new Set();
  const parts = input.split(',');

  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.includes('-')) {
      const [start, end] = trimmed.split('-').map(Number);
      if (isNaN(start) || isNaN(end) || start < 1 || end > maxEpisode || start > end) continue;
      for (let i = start; i <= end; i++) selected.add(i);
    } else {
      const num = Number(trimmed);
      if (!isNaN(num) && num >= 1 && num <= maxEpisode) selected.add(num);
    }
  }

  return selected.size > 0 ? selected : null;
}

function extractSeriesName(html) {
  const titleMatch = html.match(/<title>([^<]+?)-\s*在线观看/i) || html.match(/<title>([^<]+?)-\s*电视剧/i) || html.match(/<title>([^<]+?)-\s*动漫/i) || html.match(/<title>([^<]+?)<\/title>/i);
  if (titleMatch) return titleMatch[1].trim();
  const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
  if (h1Match) return h1Match[1].trim();
  return 'video';
}

function extractEpisodes(html, origin) {
  const regex = new RegExp(`origin=${origin}[^"]*?p=(\\d+)[^"]*"[^>]*class="[^"]*episode-btn[^"]*"[^>]*>([^<]+)</a>`, 'g');
  const episodes = [];
  let match;
  while ((match = regex.exec(html)) !== null) {
    const title = match[2].replace(/\s+/g, '').trim();
    if (title) episodes.push({ index: match[1], title });
  }
  return episodes;
}

function extractM3U8Url(html) {
  const match = html.match(/url:\s*'([^']+\.m3u8)'/);
  return match ? match[1].replace(/\\\//g, '/') : null;
}

function downloadEpisode(m3u8Url, outputPath, retries = 2) {
  try {
    const headers = '--referer "https://dyrshd.vip/" --user-agent "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"';
    const rateLimit = '--sleep-requests 1 --sleep-interval 2 --max-sleep-interval 5';
    execSync(`"${YT_DLP}" ${headers} ${rateLimit} --socket-timeout 60 --retries 3 -o "${outputPath}" "${m3u8Url}"`, { stdio: 'inherit' });
  } catch (err) {
    if (retries > 0) {
      console.log(`下载失败，重试中... (剩余 ${retries} 次)`);
      downloadEpisode(m3u8Url, outputPath, retries - 1);
    } else {
      throw err;
    }
  }
}

function getLocalEpisodes(outputDir) {
  if (!fs.existsSync(outputDir)) return new Set();
  const files = fs.readdirSync(outputDir);
  const downloaded = new Set();
  for (const f of files) {
    const match = f.match(/_(第\d+集)\.mp4$/);
    if (match) downloaded.add(match[1]);
  }
  return downloaded;
}

function readAllStdin() {
  return new Promise(resolve => {
    if (isPiped) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => data += chunk);
      process.stdin.on('end', () => {
        inputLines = data.split('\n').filter(l => l.length > 0);
        resolve();
      });
    } else {
      resolve();
    }
  });
}

async function main() {
  const args = process.argv.slice(2);
  const testMode = args.includes('--test');
  const urlArg = args.find(a => a.startsWith('http'));

  if (!urlArg) {
    console.log('用法: node download-episodes.js <URL> [--test]');
    console.log('示例: node download-episodes.js "https://dyrshd.vip/download.html?id=xxx&origin=lzm3u8&sion_id=yyy"');
    process.exit(1);
  }

  await readAllStdin();

  const params = parseUrl(urlArg);
  if (!params) {
    console.log('错误: 无法解析URL，请提供完整的下载页面链接（需包含 id, origin, sion_id）');
    process.exit(1);
  }

  console.log('正在获取集数信息...');
  const html = await fetchPage(urlArg);
  const episodes = extractEpisodes(html, params.origin);
  const seriesName = extractSeriesName(html);

  if (episodes.length === 0) {
    console.log('错误: 未找到集数信息');
    process.exit(1);
  }

  console.log(`线路: ${params.origin} - ${episodes.length} 集`);
  console.log(`可用集数: 第01集 ~ 第${String(episodes.length).padStart(2, '0')}集`);

  let selectedEpisodes = episodes;

  if (!testMode) {
    const selection = await ask('\n下载哪些集数？(直接回车=全部，输入范围如 "1-10"，或指定如 "1,3,5"): ');
    if (selection) {
      const selectedNums = parseEpisodeSelection(selection, episodes.length);
      if (selectedNums) {
        selectedEpisodes = episodes.filter(ep => {
          const epNum = parseInt(ep.title.replace('第', '').replace('集', ''));
          return selectedNums.has(epNum);
        });
        console.log(`已选择 ${selectedEpisodes.length} 集`);
      } else {
        console.log('输入格式无效，将下载全部集数');
      }
    }
  }

  const baseDir = path.join(__dirname, 'download');
  if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir);
  const outputDir = path.join(baseDir, seriesName);
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir);

  const downloaded = getLocalEpisodes(outputDir);
  let targetEpisodes = selectedEpisodes.filter(ep => !downloaded.has(ep.title));

  if (downloaded.size > 0) {
    const selectedDownloaded = selectedEpisodes.filter(ep => downloaded.has(ep.title));
    if (selectedDownloaded.length > 0) {
      console.log(`\n已下载 ${selectedDownloaded.length} 集: ${selectedDownloaded.map(e => e.title).sort().join(', ')}`);

      const action = await ask(`\n${selectedDownloaded.length} 集已存在，选择操作: [s]跳过 / [o]覆盖: `);
      if (action === 'o' || action === 'O') {
        const confirm = await ask('确认覆盖已下载的文件？(y/N): ');
        if (confirm === 'y' || confirm === 'Y') {
          console.log('将覆盖已下载的文件');
          targetEpisodes = selectedEpisodes;
        } else {
          console.log('已取消覆盖，将跳过已下载集数');
        }
      } else {
        console.log('将跳过已下载的集数');
      }
    }
  }

  if (testMode) {
    if (targetEpisodes.length === 0) {
      console.log('\n[测试模式] 所有集数已下载完毕');
      process.exit(0);
    }
    console.log(`\n[测试模式] 将下载下一集: ${targetEpisodes[0].title}`);
    targetEpisodes = [targetEpisodes[0]];
  } else {
    console.log(`\n待下载 ${targetEpisodes.length} 集`);
  }

  for (const ep of targetEpisodes) {
    console.log(`\n处理: ${ep.title}`);

    await new Promise(r => setTimeout(r, 2000)); // 延迟避免限流
    const epPageUrl = `https://dyrshd.vip/download.html?id=${params.id}&origin=${params.origin}&p=${ep.index}&sion_id=${params.sionId}`;
    const epHtml = await fetchPage(epPageUrl);
    const m3u8Url = extractM3U8Url(epHtml);

    if (!m3u8Url) {
      console.log(`跳过 ${ep.title}: 未找到 M3U8 URL`);
      continue;
    }

    console.log(`M3U8: ${m3u8Url}`);

    console.log('等待 5 秒后开始下载...');
    await new Promise(r => setTimeout(r, 5000));

    const outputPath = path.join(outputDir, `${seriesName}_${ep.title}.mp4`);
    try {
      downloadEpisode(m3u8Url, outputPath);
      console.log(`完成: ${ep.title}`);
    } catch (err) {
      console.error(`失败: ${ep.title} - ${err.message}`);
    }

    if (testMode) {
      console.log('\n测试完成，脚本已停止。');
      break;
    }

    await new Promise(r => setTimeout(r, 5000)); // 增加到5秒
  }

  console.log('\n全部完成!');
}

main().catch(console.error);
