/**
 * UniApp Cross Package Dependency Analyzer
 * 
 * 分析 UniApp 项目中各分包之间的跨包依赖关系
 * 提供类似 BundleAnalyzerPlugin 的 Web 可视化界面
 * 
 * @author 
 * @license MIT
 */
const fs = require('fs');
const path = require('path');
const json5 = require('json5');
const http = require('http');

class UniAppCrossPackageAnalyzer {
    constructor(options = {}) {
        // 配置项
        this.port = options.port || 8889;
        this.openBrowser = options.openBrowser !== false;
        this.analyzerMode = options.analyzerMode || 'server'; // 'server' | 'static' | 'json' | 'disabled'
        this.reportFilename = options.reportFilename || 'cross-package-report.html';
        this.statsFilename = options.statsFilename || 'cross-package-stats.json';
        this.pagesJsonPath = options.pagesJsonPath || 'pages.json'; // 相对于 inputDir
        this.inputDir = options.inputDir || process.env.UNI_INPUT_DIR || 'src';
        
        // 内部状态
        this.subPackageRoots = [];
        this.mainPackagePrefixes = [];
        this.dependencyGraph = {
            nodes: [],
            links: [],
            packages: {},
            crossDeps: [],
            packageDeps: {}
        };
    }

    cleanPath(filePath) {
        if (!filePath) return filePath;
        let cleaned = filePath.split('?')[0];
        try { cleaned = decodeURIComponent(cleaned); } catch (e) {}
        return cleaned;
    }

    extractPrefix(pagePath) {
        const parts = pagePath.split('/');
        if (parts.length >= 2) {
            if (parts[0] === 'shares' && parts.length >= 2) {
                return `${parts[0]}/${parts[1]}/`;
            }
            return `${parts[0]}/`;
        }
        return pagePath;
    }

    apply(compiler) {
        const inputPath = this.inputDir.startsWith('/') ? this.inputDir : 
            path.resolve(compiler.context || process.cwd(), this.inputDir);

        // 读取 pages.json 配置
        try {
            const pagesJsonFullPath = path.join(inputPath, this.pagesJsonPath);
            const pagesJson = json5.parse(fs.readFileSync(pagesJsonFullPath, 'utf8'));
            
            this.subPackageRoots = (pagesJson.subPackages || []).map(pkg => pkg.root);
            
            const prefixSet = new Set();
            (pagesJson.pages || []).forEach(p => {
                const prefix = this.extractPrefix(p.path);
                prefixSet.add(prefix);
            });
            this.mainPackagePrefixes = Array.from(prefixSet);
            
            // 初始化主包
            this.dependencyGraph.packages['main'] = {
                name: '主包',
                root: 'main',
                files: [],
                size: 0
            };
            this.dependencyGraph.packageDeps['main'] = {
                imports: [],
                importedBy: []
            };
            
            // 初始化分包
            this.subPackageRoots.forEach(root => {
                this.dependencyGraph.packages[root] = {
                    name: root,
                    root: root,
                    files: [],
                    size: 0
                };
                this.dependencyGraph.packageDeps[root] = {
                    imports: [],
                    importedBy: []
                };
            });
            
        } catch (e) {
            console.warn('[UniAppCrossPackageAnalyzer] 无法读取 pages.json:', e.message);
            return;
        }

        if (this.subPackageRoots.length === 0) {
            console.warn('[UniAppCrossPackageAnalyzer] 未检测到分包配置');
            return;
        }

        // 分析模块依赖
        compiler.hooks.compilation.tap('UniAppCrossPackageAnalyzer', (compilation) => {
            compilation.hooks.finishModules.tap('UniAppCrossPackageAnalyzer', (modules) => {
                this.analyzeModules(modules, inputPath);
            });
        });

        // 构建完成后生成报告
        compiler.hooks.done.tap('UniAppCrossPackageAnalyzer', (stats) => {
            this.generateReport(stats, compiler.outputPath);
        });
    }

    analyzeModules(modules, inputPath) {
        const nodeMap = new Map();
        const linkSet = new Set();
        
        // 第一遍：收集所有模块
        for (const module of modules) {
            if (!module.resource || !module.resource.includes(inputPath)) continue;
            
            const rawPath = module.resource.replace(inputPath, '').replace(/\\/g, '/');
            const modulePath = this.cleanPath(rawPath);
            
            if (modulePath.includes('node_modules')) continue;
            
            const packageName = this.getPackageName(modulePath);
            const size = this.getModuleSize(module);
            
            const node = {
                id: modulePath,
                name: path.basename(modulePath),
                path: modulePath,
                package: packageName,
                size: size,
                imports: [],
                importedBy: []
            };
            
            nodeMap.set(modulePath, node);
            
            if (this.dependencyGraph.packages[packageName]) {
                this.dependencyGraph.packages[packageName].files.push(modulePath);
                this.dependencyGraph.packages[packageName].size += size;
            }
        }
        
        // 第二遍：分析依赖关系
        for (const module of modules) {
            if (!module.resource || !module.resource.includes(inputPath)) continue;
            
            const rawPath = module.resource.replace(inputPath, '').replace(/\\/g, '/');
            const sourcePath = this.cleanPath(rawPath);
            
            if (sourcePath.includes('node_modules')) continue;
            
            const sourceNode = nodeMap.get(sourcePath);
            if (!sourceNode) continue;
            
            if (module.dependencies) {
                for (const dep of module.dependencies) {
                    const depModule = dep.module || dep._module;
                    if (!depModule || !depModule.resource) continue;
                    
                    const rawDepPath = depModule.resource.replace(inputPath, '').replace(/\\/g, '/');
                    const targetPath = this.cleanPath(rawDepPath);
                    
                    if (targetPath.includes('node_modules')) continue;
                    
                    const targetNode = nodeMap.get(targetPath);
                    if (!targetNode) continue;
                    
                    sourceNode.imports.push(targetPath);
                    targetNode.importedBy.push(sourcePath);
                    
                    const sourcePackage = this.getPackageName(sourcePath);
                    const targetPackage = this.getPackageName(targetPath);
                    
                    // 跨包依赖检测
                    if (sourcePackage !== targetPackage) {
                        const linkKey = `${sourcePath}|${targetPath}`;
                        if (!linkSet.has(linkKey)) {
                            linkSet.add(linkKey);
                            
                            const location = this.getImportLocation(dep);
                            const depInfo = {
                                source: sourcePath,
                                target: targetPath,
                                sourcePackage: sourcePackage,
                                targetPackage: targetPackage,
                                size: targetNode.size,
                                location: location,
                                request: dep.request || dep.userRequest || targetPath
                            };
                            
                            this.dependencyGraph.crossDeps.push(depInfo);
                            this.dependencyGraph.links.push({
                                source: sourcePath,
                                target: targetPath,
                                sourcePackage: sourcePackage,
                                targetPackage: targetPackage,
                                value: targetNode.size
                            });
                            
                            if (this.dependencyGraph.packageDeps[sourcePackage]) {
                                this.dependencyGraph.packageDeps[sourcePackage].imports.push(depInfo);
                            }
                            if (this.dependencyGraph.packageDeps[targetPackage]) {
                                this.dependencyGraph.packageDeps[targetPackage].importedBy.push(depInfo);
                            }
                        }
                    }
                }
            }
        }
        
        this.dependencyGraph.nodes = Array.from(nodeMap.values());
    }

    getPackageName(modulePath) {
        const normalizedPath = modulePath.replace(/^\//, '');
        for (const root of this.subPackageRoots) {
            if (normalizedPath.startsWith(root + '/') || normalizedPath === root) {
                return root;
            }
        }
        return 'main';
    }

    getModuleSize(module) {
        try {
            if (typeof module.size === 'function') return module.size();
            if (module._source && module._source._value) {
                return Buffer.byteLength(module._source._value, 'utf8');
            }
            if (module.originalSource) {
                const source = module.originalSource();
                if (source && source.source) {
                    return Buffer.byteLength(source.source(), 'utf8');
                }
            }
        } catch (e) {}
        return 0;
    }

    getImportLocation(dep) {
        let line = '?', column = '?';
        if (dep.loc) {
            if (dep.loc.start) {
                line = dep.loc.start.line;
                column = dep.loc.start.column;
            } else if (typeof dep.loc.line === 'number') {
                line = dep.loc.line;
                column = dep.loc.column || 0;
            }
        }
        return { line, column };
    }

    formatSize(bytes) {
        if (bytes === 0) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    generateReport(stats, outputPath) {
        this.printSummary();
        
        if (this.analyzerMode === 'disabled') return;
        
        const reportData = this.prepareReportData();
        
        if (this.analyzerMode === 'json') {
            const jsonPath = path.join(outputPath, this.statsFilename);
            fs.writeFileSync(jsonPath, JSON.stringify(reportData, null, 2));
            console.log(`[UniAppCrossPackageAnalyzer] JSON 报告已生成: ${jsonPath}`);
            return;
        }
        
        const html = this.generateHTML(reportData);
        
        if (this.analyzerMode === 'static') {
            const htmlPath = path.join(outputPath, this.reportFilename);
            fs.writeFileSync(htmlPath, html);
            console.log(`[UniAppCrossPackageAnalyzer] HTML 报告已生成: ${htmlPath}`);
            return;
        }
        
        this.startServer(html);
    }

    prepareReportData() {
        const crossDepsByPackage = {};
        
        for (const dep of this.dependencyGraph.crossDeps) {
            const key = `${dep.sourcePackage} -> ${dep.targetPackage}`;
            if (!crossDepsByPackage[key]) {
                crossDepsByPackage[key] = {
                    sourcePackage: dep.sourcePackage,
                    targetPackage: dep.targetPackage,
                    count: 0,
                    totalSize: 0,
                    deps: []
                };
            }
            crossDepsByPackage[key].count++;
            crossDepsByPackage[key].totalSize += dep.size;
            crossDepsByPackage[key].deps.push(dep);
        }
        
        const allPackages = Object.keys(this.dependencyGraph.packages);
        const subPackageOnly = allPackages.filter(p => p !== 'main');
        
        return {
            packages: this.dependencyGraph.packages,
            allPackages: allPackages,
            subPackages: subPackageOnly,
            packageDeps: this.dependencyGraph.packageDeps,
            crossDeps: this.dependencyGraph.crossDeps,
            crossDepsByPackage: Object.values(crossDepsByPackage),
            links: this.dependencyGraph.links,
            nodes: this.dependencyGraph.nodes,
            summary: {
                totalPackages: allPackages.length,
                totalSubPackages: subPackageOnly.length,
                totalCrossDeps: this.dependencyGraph.crossDeps.length,
                totalCrossDepSize: this.dependencyGraph.crossDeps.reduce((sum, d) => sum + d.size, 0)
            }
        };
    }

    printSummary() {
        console.log('\n' + '='.repeat(80));
        console.log('[UniAppCrossPackageAnalyzer] 跨包依赖分析结果');
        console.log('='.repeat(80));
        
        const crossDeps = this.dependencyGraph.crossDeps;
        
        if (crossDeps.length === 0) {
            console.log('未检测到跨包依赖');
            console.log('='.repeat(80) + '\n');
            return;
        }
        
        const groupedByRoute = {};
        for (const dep of crossDeps) {
            const key = `${dep.sourcePackage} -> ${dep.targetPackage}`;
            if (!groupedByRoute[key]) {
                groupedByRoute[key] = { count: 0, size: 0, files: new Set() };
            }
            groupedByRoute[key].count++;
            groupedByRoute[key].size += dep.size;
            groupedByRoute[key].files.add(dep.target);
        }
        
        const totalSize = crossDeps.reduce((sum, d) => sum + d.size, 0);
        
        console.log(`共检测到 ${crossDeps.length} 处跨包依赖`);
        console.log(`预估影响体积: ${this.formatSize(totalSize)}\n`);
        
        console.log('--- 跨包依赖路径统计 ---');
        const sortedRoutes = Object.entries(groupedByRoute)
            .sort((a, b) => b[1].size - a[1].size);
        
        for (const [route, stats] of sortedRoutes) {
            console.log(`  ${route}: ${stats.count} 处引用, ${stats.files.size} 个文件, ${this.formatSize(stats.size)}`);
        }
        
        console.log('\n' + '='.repeat(80) + '\n');
    }

    startServer(html) {
        const server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
        });
        
        server.listen(this.port, () => {
            const url = `http://localhost:${this.port}`;
            console.log(`[UniAppCrossPackageAnalyzer] 可视化报告服务已启动: ${url}`);
            
            if (this.openBrowser) {
                try {
                    const open = require('open');
                    open(url).catch(() => {
                        console.log(`请手动打开浏览器访问: ${url}`);
                    });
                } catch (e) {
                    console.log(`请手动打开浏览器访问: ${url}`);
                }
            }
        });
        
        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.log(`[UniAppCrossPackageAnalyzer] 端口 ${this.port} 已被占用，尝试端口 ${this.port + 1}`);
                this.port++;
                this.startServer(html);
            }
        });
    }


    generateHTML(data) {
        const htmlTemplate = require('./template');
        return htmlTemplate(data, this.formatSize.bind(this));
    }
}

module.exports = UniAppCrossPackageAnalyzer;
module.exports.UniAppCrossPackageAnalyzer = UniAppCrossPackageAnalyzer;
