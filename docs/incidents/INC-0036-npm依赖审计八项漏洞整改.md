# INC-0036：npm依赖审计八项漏洞整改

状态：已生产发布并关闭本次8项审计缺口
日期：2026-10-08

## 现象与根因

0.8.3.21生产安装审计报8项：1低、3中、3高、1严重。依赖清单及锁文件保留旧版本；Mammoth CLI传递依赖argparse 1→sprintf-js使同一根问题上卷为3项。浏览器独立DOMPurify副本不随npm安装更新，需要同时更新副本与三个页面的缓存版本。不是安全性数据接口漏洞，也没有本次入侵证据。

## 修复范围与依赖链

| 审计对象 | 本次处理 |
|---|---|
| proxy-addr（critical） | Express 4依赖覆盖为2.0.8，保留既有loopback代理信任配置 |
| brace-expansion（high） | 根与ExcelJS嵌套覆盖同步为^5.0.12，实际锁定5.0.12 |
| DOMPurify（low） | npm及public/vendor副本3.4.16；index/share-knowledge/ipo-report三个页面引用同步 |
| Nodemailer（high） | 9.1.1→10.0.16；验证离线MIME及现有告警回归，不发送真实邮件 |
| Undici（high） | 8.9.0→8.11.2；本地Node22.22.3、生产22.23.2满足>=22.19运行要求 |
| Mammoth/argparse/sprintf-js（3项moderate） | 保留Mammoth1.12.0，精确覆盖其argparse为2.0.1，移除sprintf-js链；实际DOCX CLI转换验证旧API兼容 |

上游依据：[proxy-addr修复公告](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)、[sprintf-js公告](https://github.com/advisories/GHSA-hp3w-g68c-fv3c)及npm审计实时响应。sprintf-js登记版本尚无修复，不能盲目采用audit fix --force建议降级Mammoth到0.3.29；替换传递链并验证完整转换行为。

## 架构对齐与验收

沿用Node/Express、文件解析Worker、SMTP、受控HTTP客户端及前端净化器。没有新数据库结构、金融事实、任务或数据同步。改动影响依赖→服务/上传/邮件/抓取→接口/页面，数据层不变。已有CI的dependency-audit保持高危阻断；没有另建审计调度器。

新增dependency-security回归验证错误IPv4-mapped IPv6前缀不能信任公网地址、loopback可用、Mammoth DOCX CLI真实转换、Nodemailer离线MIME、浏览器副本与npm字节一致；全量现有XSS/上传/告警/安全/移动DOM测试共同回归。本地npm audit（全部及omit=dev）均0，npm ls无sprintf-js，全部同类安装路径已核查；零审计仅代表当次注册表已知npm漏洞，不宣称整个网站绝对安全。

按低性能模式未打开浏览器或做真机视觉验收；前端仅替换净化资源及引用缓存版本，无布局或交互改动。生产标准发布、三单元、health/ready、相关资源哈希与接口、生产npm审计将在执行后补记。

本地最终验收：全量159通过、0失败、0跳过，知识门禁与差异检查通过；health=0.8.3.22，三个页面新版DOMPurify引用均200、资源哈希与仓库一致。npm audit全量与生产依赖均0（生产依赖audit-level=low亦返回0）。邮件只做离线回归，未发送真实邮件。

## 2026-10-08 生产验收回执

业务提交0f66475已推送master并经标准脚本发布0.8.3.22。备份portfolio_20261008_185937.sql.gz.gpg，Result=success/ExecMainStatus=0；Web/Worker/健康定时器active/enabled，health版本一致、ready数据库/Redis正常。

生产npm ci及随后npm audit --omit=dev均0漏洞、审计退出0；安装实测DOMPurify3.4.16、Nodemailer10.0.16、Undici8.11.2、proxy-addr2.0.8、argparse2.0.1。以portfolio-app运行dependency-security.test.js通过，代理拒绝伪造、实际DOCX CLI、离线MIME及资源一致性再次验证；未发真实邮件。首页/分享/IPO报告页均200且引用新版净化器，线上资源哈希与仓库一致、changelog0.8.3.22。可转债安全性API现役309条、三指标空值0，原修复维持。未进行数据库业务同步或任务补跑，未做浏览器/真机验收。

## 2026-10-24 新一轮4项依赖整改（0.8.4.33，待发布）

本轮独立于10-08已关闭的8项。npm审计确认body-parser压缩请求体尾部字节DoS、Multer异步fileFilter请求结束DoS、Undici解析/校验与内容编码DoS、Nodemailer收件人语法歧义；按官方npm升级body-parser1.20.9、Multer2.5.0、Undici8.12.3、Nodemailer10.2.1，不做强制跨主版本升级。

本地审计0；真实本机HTTP验证压缩JSON/异常尾部400和multipart文件上传，新Undici请求可用；离线MIME及三类收件人语法隔离、原DOCX CLI与vendor兼容通过，未发送真实邮件。完整测试与生产npm ci/审计、服务/接口验收待最终记录。

## 2026-12-04 IPO 发布依赖审计阻断

0.9.6.20 首个进入 CI 的候选 ab8b791c 依赖审计失败。npm 当次报告将 GHSA-hrxw-jjj6-2g2j 判为 high；维护方公告给出的修复下限为 3.5.0。仓库解析到 3.4.17，Web 另外交付同版本的独立浏览器资源。0.9.6.20 候选同步升级锁文件、浏览器副本和首页、公开分享、IPO 报告三处缓存参数至 3.5.1。复跑 npm audit --audit-level=high 退出 0，另有 7 项 moderate。发布验收以本版本发布回执为准。[维护方公告](https://github.com/cure53/DOMPurify/security/advisories/GHSA-hrxw-jjj6-2g2j)。
