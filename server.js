import express from 'express';
import path from 'path';
import fs from 'fs';
import http from 'http';
import https from 'https';
import { fileURLToPath } from 'url';
import { exec } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/videos', express.static(__dirname));
app.use('/download', express.static(path.join(__dirname, 'output')));

const TEMP_DIR = path.join(__dirname, 'temp');
const OUTPUT_DIR = path.join(__dirname, 'output');
const BG_VIDEO_DIR = path.join(__dirname, 'bg_videos');

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (!fs.existsSync(BG_VIDEO_DIR)) fs.mkdirSync(BG_VIDEO_DIR, { recursive: true });

app.use('/videos', express.static(BG_VIDEO_DIR));

function splitSentences(text) {
    return text.split(/[。！？.!?\n]+/).map(s => s.trim()).filter(s => s.length > 0);
}

function getAudioDuration(audioPath) {
    return new Promise((resolve) => {
        const cmd = `ffprobe -v error -select_streams a:0 -show_entries stream=duration -of csv=p=0 "${audioPath}"`;
        exec(cmd, (err, stdout) => {
            if (err) { resolve(3); return; }
            const duration = parseFloat(stdout.trim());
            resolve(isNaN(duration) || duration < 0.5 ? 3 : duration);
        });
    });
}

function generateAudioWithPython(text, outputPath) {
    return new Promise((resolve, reject) => {
        const scriptPath = path.join(__dirname, 'generate_audio.py');
        const textPath = path.join(TEMP_DIR, `audio_text_${Date.now()}.txt`);
        fs.writeFileSync(textPath, text);
        exec(`python3 "${scriptPath}" "$(cat "${textPath}")" "${outputPath}"`, (err, stdout, stderr) => {
            fs.unlinkSync(textPath);
            if (err) { reject(err); } else { resolve(outputPath); }
        });
    });
}

function generateImage(text, outputPath, settings) {
    return new Promise((resolve, reject) => {
        const scriptPath = path.join(__dirname, 'generate_image_config.py');
        const config = {
            text, outputPath,
            width: 352, height: 288,
            fontSize: settings.fontSize || 20,
            boxWidth: settings.boxWidth || 300,
            boxHeight: settings.boxHeight || 80,
            positionX: settings.positionX || 26,
            positionY: settings.positionY || 104
        };
        const configPath = path.join(TEMP_DIR, `config_${Date.now()}.json`);
        fs.writeFileSync(configPath, JSON.stringify(config));
        exec(`python3 "${scriptPath}" "${configPath}"`, (err, stdout, stderr) => {
            fs.unlinkSync(configPath);
            if (err) { reject(err); } else { resolve(outputPath); }
        });
    });
}

function mergeAudios(audioPaths, outputPath) {
    return new Promise((resolve, reject) => {
        const listFile = path.join(TEMP_DIR, 'audio-concat-list.txt');
        const listContent = audioPaths.map(p => `file '${p.replace(/'/g, "\\'")}'`).join('\n');
        fs.writeFileSync(listFile, listContent);
        exec(`ffmpeg -y -f concat -safe 0 -i "${listFile}" -c:a aac -b:a 192k "${outputPath}"`, (err, stdout, stderr) => {
            fs.unlinkSync(listFile);
            if (err) { reject(err); } else { resolve(outputPath); }
        });
    });
}

function createContinuousVideo(testMp4Path, audioPath, overlays, outputPath) {
    return new Promise((resolve, reject) => {
        let filterParts = [];
        let inputs = ['-i', testMp4Path, '-i', audioPath];
        let lastOutput = '[0:v]';
        
        for (let i = 0; i < overlays.length; i++) {
            const overlay = overlays[i];
            inputs.push('-i', overlay.imagePath);
            const inputIndex = i + 2;
            const start = overlay.start.toFixed(2);
            const end = overlay.end.toFixed(2);
            const outputLabel = i < overlays.length - 1 ? `[v${i}]` : '';
            filterParts.push(`${lastOutput}[${inputIndex}:v]overlay=0:0:enable='between(t,${start},${end})'${outputLabel}`);
            if (i < overlays.length - 1) {
                filterParts.push(';');
                lastOutput = `[v${i}]`;
            }
        }
        
        const filterComplex = filterParts.join('');
        const cmd = `ffmpeg -y -stream_loop -1 ${inputs.map(p => `"${p}"`).join(' ')} -filter_complex "${filterComplex}" -map 1:a -t ${overlays[overlays.length - 1].end.toFixed(2)} -c:v libx264 -pix_fmt yuv420p -c:a aac -b:a 192k -shortest "${outputPath}"`;
        
        exec(cmd, (err, stdout, stderr) => {
            if (err) { reject(err); } else { resolve(outputPath); }
        });
    });
}

// ============ ComfyUI API ============

function comfyuiRequest(url, method, body) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(url);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;
        const options = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port,
            path: parsedUrl.pathname + parsedUrl.search,
            method,
            headers: { 'Content-Type': 'application/json' }
        };
        
        if (body) {
            const data = JSON.stringify(body);
            options.headers['Content-Length'] = Buffer.byteLength(data);
        }
        
        const req = protocol.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    resolve(JSON.parse(data));
                } catch (e) {
                    reject(new Error('解析响应失败: ' + data));
                }
            });
        });
        
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

function buildWan21Workflow(prompt, frames) {
    return {
        "90": {
            "inputs": {
                "clip_name": "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
                "type": "wan",
                "device": "default"
            },
            "class_type": "CLIPLoader",
            "_meta": { "title": "Load CLIP" }
        },
        "91": {
            "inputs": {
                "text": "色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走，裸露，NSFW",
                "clip": ["90", 0]
            },
            "class_type": "CLIPTextEncode",
            "_meta": { "title": "CLIP Text Encode (Negative Prompt)" }
        },
        "92": {
            "inputs": {
                "vae_name": "wan_2.1_vae.safetensors"
            },
            "class_type": "VAELoader",
            "_meta": { "title": "Load VAE" }
        },
        "93": {
            "inputs": {
                "shift": 8.0,
                "model": ["101", 0]
            },
            "class_type": "ModelSamplingSD3",
            "_meta": { "title": "ModelSamplingSD3" }
        },
        "94": {
            "inputs": {
                "shift": 8.0,
                "model": ["102", 0]
            },
            "class_type": "ModelSamplingSD3",
            "_meta": { "title": "ModelSamplingSD3" }
        },
        "95": {
            "inputs": {
                "add_noise": "disable",
                "noise_seed": Math.floor(Math.random() * 2147483647),
                "steps": 20,
                "cfg": 3.5,
                "sampler_name": "euler",
                "scheduler": "simple",
                "start_at_step": 10,
                "end_at_step": 10000,
                "return_with_leftover_noise": "disable",
                "model": ["94", 0],
                "positive": ["99", 0],
                "negative": ["91", 0],
                "latent_image": ["96", 0]
            },
            "class_type": "KSamplerAdvanced",
            "_meta": { "title": "KSampler (Advanced)" }
        },
        "96": {
            "inputs": {
                "add_noise": "enable",
                "noise_seed": Math.floor(Math.random() * 2147483647),
                "steps": 20,
                "cfg": 3.5,
                "sampler_name": "euler",
                "scheduler": "simple",
                "start_at_step": 0,
                "end_at_step": 10,
                "return_with_leftover_noise": "enable",
                "model": ["93", 0],
                "positive": ["99", 0],
                "negative": ["91", 0],
                "latent_image": ["104", 0]
            },
            "class_type": "KSamplerAdvanced",
            "_meta": { "title": "KSampler (Advanced)" }
        },
        "97": {
            "inputs": {
                "samples": ["95", 0],
                "vae": ["92", 0]
            },
            "class_type": "VAEDecode",
            "_meta": { "title": "VAE Decode" }
        },
        "98": {
            "inputs": {
                "filename_prefix": "video/ComfyUI",
                "format": "auto",
                "codec": "auto",
                "video": ["100", 0]
            },
            "class_type": "SaveVideo",
            "_meta": { "title": "Save Video" }
        },
        "99": {
            "inputs": {
                "text": prompt,
                "clip": ["90", 0]
            },
            "class_type": "CLIPTextEncode",
            "_meta": { "title": "CLIP Text Encode (Positive Prompt)" }
        },
        "100": {
            "inputs": {
                "fps": 16,
                "images": ["97", 0]
            },
            "class_type": "CreateVideo",
            "_meta": { "title": "Create Video" }
        },
        "101": {
            "inputs": {
                "unet_name": "wan2.1_t2v_14B_fp8_e4m3fn.safetensors",
                "weight_dtype": "default"
            },
            "class_type": "UNETLoader",
            "_meta": { "title": "Load Diffusion Model" }
        },
        "102": {
            "inputs": {
                "unet_name": "wan2.1_t2v_14B_fp8_e4m3fn.safetensors",
                "weight_dtype": "default"
            },
            "class_type": "UNETLoader",
            "_meta": { "title": "Load Diffusion Model" }
        },
        "104": {
            "inputs": {
                "width": 832,
                "height": 480,
                "length": frames,
                "batch_size": 1
            },
            "class_type": "EmptyHunyuanLatentVideo",
            "_meta": { "title": "EmptyHunyuanLatentVideo" }
        }
    };
}

function downloadFile(url, destPath) {
    return new Promise((resolve, reject) => {
        const protocol = url.startsWith('https') ? https : http;
        const file = fs.createWriteStream(destPath);
        protocol.get(url, (response) => {
            if (response.statusCode === 301 || response.statusCode === 302) {
                downloadFile(response.headers.location, destPath).then(resolve).catch(reject);
                return;
            }
            response.pipe(file);
            file.on('finish', () => {
                file.close();
                resolve(destPath);
            });
        }).on('error', (err) => {
            if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
            reject(err);
        });
    });
}

// ============ API 路由 ============

app.post('/generate-bg-video', async (req, res) => {
    try {
        const { comfyuiUrl, prompt, frames } = req.body;
        
        if (!comfyuiUrl || !prompt) {
            return res.status(400).json({ success: false, error: '缺少 ComfyUI 地址或提示词' });
        }
        
        const videoFrames = frames || 33;
        console.log('提交 ComfyUI 视频生成任务:', prompt, '帧数:', videoFrames);
        
        const workflow = buildWan21Workflow(prompt, videoFrames);
        
        const result = await comfyuiRequest(`${comfyuiUrl}/prompt`, 'POST', { prompt: workflow });
        
        if (result.prompt_id) {
            console.log('ComfyUI 任务ID:', result.prompt_id);
            res.json({ success: true, promptId: result.prompt_id });
        } else {
            const errMsg = result.error?.message || result.node_errors || JSON.stringify(result);
            console.error('创建任务失败:', errMsg);
            res.status(500).json({ success: false, error: typeof errMsg === 'object' ? JSON.stringify(errMsg) : errMsg });
        }
    } catch (error) {
        console.error('生成背景视频出错:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/poll-bg-video', async (req, res) => {
    try {
        const { promptId, comfyuiUrl } = req.query;
        
        if (!promptId || !comfyuiUrl) {
            return res.status(400).json({ status: 'failed', message: '缺少参数' });
        }
        
        const result = await comfyuiRequest(`${comfyuiUrl}/history/${promptId}`, 'GET');
        
        if (!result[promptId]) {
            const statusResult = await comfyuiRequest(`${comfyuiUrl}/queue`, 'GET');
            const queued = statusResult.queue_running?.some(item => item[1] === promptId) ||
                           statusResult.queue_pending?.some(item => item[1] === promptId);
            
            if (queued) {
                res.json({ status: 'running', progress: 10, currentStep: '排队/执行中' });
            } else {
                res.json({ status: 'failed', message: '任务未找到' });
            }
            return;
        }
        
        const taskInfo = result[promptId];
        
        if (taskInfo.status && taskInfo.status.completed) {
            const outputs = taskInfo.outputs;
            res.json({ status: 'completed', outputs });
        } else if (taskInfo.status && taskInfo.status.status_str === 'error') {
            const messages = taskInfo.status.messages || [];
            const errMsg = messages.map(m => m[1]?.message || '').join('; ') || '执行出错';
            res.json({ status: 'failed', message: errMsg });
        } else {
            let progress = 0;
            let currentStep = '';
            if (taskInfo.status && taskInfo.status.messages) {
                const msgs = taskInfo.status.messages;
                for (const msg of msgs) {
                    if (msg[0] === 'execution_cached') {
                        progress = 20;
                    } else if (msg[0] === 'progress') {
                        const step = msg[1]?.value || 0;
                        const total = msg[1]?.max || 1;
                        progress = 20 + (step / total) * 70;
                        currentStep = `${step}/${total}`;
                    }
                }
            }
            res.json({ status: 'running', progress, currentStep });
        }
    } catch (error) {
        res.json({ status: 'failed', message: error.message });
    }
});

app.post('/save-bg-video', async (req, res) => {
    try {
        const { comfyuiUrl, outputs } = req.body;
        
        if (!comfyuiUrl || !outputs) {
            return res.status(400).json({ success: false, error: '缺少参数' });
        }
        
        let videoFilename = null;
        let videoSubfolder = '';
        
        for (const nodeId in outputs) {
            const nodeOutput = outputs[nodeId];
            if (nodeOutput.videos && nodeOutput.videos.length > 0) {
                videoFilename = nodeOutput.videos[0].filename;
                videoSubfolder = nodeOutput.videos[0].subfolder || '';
                break;
            }
            if (nodeOutput.gifs && nodeOutput.gifs.length > 0) {
                videoFilename = nodeOutput.gifs[0].filename;
                videoSubfolder = nodeOutput.gifs[0].subfolder || '';
                break;
            }
        }
        
        if (!videoFilename) {
            return res.status(400).json({ success: false, error: '未找到生成的视频文件' });
        }
        
        const downloadUrl = `${comfyuiUrl}/view?filename=${encodeURIComponent(videoFilename)}&subfolder=${encodeURIComponent(videoSubfolder)}&type=output`;
        
        const localFilename = `ai_bg_${Date.now()}.mp4`;
        const destPath = path.join(BG_VIDEO_DIR, localFilename);
        
        console.log('从 ComfyUI 下载视频:', downloadUrl);
        await downloadFile(downloadUrl, destPath);
        
        res.json({ success: true, filename: localFilename });
    } catch (error) {
        console.error('保存背景视频出错:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/generate', async (req, res) => {
    try {
        const settings = req.body;
        const outputFilename = `output_${Date.now()}.mp4`;
        const outputPath = path.join(OUTPUT_DIR, outputFilename);
        
        console.log('开始生成视频...');
        
        const sentences = splitSentences(settings.textContent);
        console.log(`共 ${sentences.length} 句`);
        
        const audioPaths = [];
        const imagePaths = [];
        const durations = [];
        
        for (let i = 0; i < sentences.length; i++) {
            const sentence = sentences[i];
            console.log(`处理第 ${i + 1}/${sentences.length} 句: ${sentence.substring(0, 30)}...`);
            
            const audioPath = path.join(TEMP_DIR, `audio_${Date.now()}_${i}.mp3`);
            await generateAudioWithPython(sentence, audioPath);
            audioPaths.push(audioPath);
            
            const duration = await getAudioDuration(audioPath);
            durations.push(duration);
            
            const imagePath = path.join(TEMP_DIR, `image_${Date.now()}_${i}.png`);
            await generateImage(sentence, imagePath, settings);
            imagePaths.push(imagePath);
        }
        
        const overlays = [];
        let currentTime = 0;
        for (let i = 0; i < sentences.length; i++) {
            overlays.push({
                imagePath: imagePaths[i],
                start: currentTime,
                end: currentTime + durations[i]
            });
            currentTime += durations[i];
        }
        
        const mergedAudioPath = path.join(TEMP_DIR, `merged_${Date.now()}.m4a`);
        await mergeAudios(audioPaths, mergedAudioPath);
        
        let bgVideoPath = path.join(__dirname, settings.backgroundVideo || 'test.mp4');
        if (!fs.existsSync(bgVideoPath)) {
            bgVideoPath = path.join(BG_VIDEO_DIR, settings.backgroundVideo || 'test.mp4');
        }
        
        await createContinuousVideo(bgVideoPath, mergedAudioPath, overlays, outputPath);
        
        console.log(`视频已生成: ${outputPath}`);
        
        audioPaths.forEach(p => fs.existsSync(p) && fs.unlinkSync(p));
        imagePaths.forEach(p => fs.existsSync(p) && fs.unlinkSync(p));
        fs.existsSync(mergedAudioPath) && fs.unlinkSync(mergedAudioPath);
        
        res.json({ success: true, filename: outputFilename });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public/index.html'));
});

app.listen(PORT, () => {
    console.log(`🚀 服务器已启动: http://localhost:${PORT}`);
    console.log(`📁 访问该地址即可使用视频生成器！`);
});
