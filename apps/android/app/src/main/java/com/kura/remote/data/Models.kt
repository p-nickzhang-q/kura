package com.kura.remote.data

/** 服务器连接配置 (SharedPreferences 私有存储; token 不进日志/崩溃文案)。 */
data class ServerConfig(
    val baseUrl: String,
    val token: String,
)

/** 单个文件的播放进度, 对应服务端 playback_progress 与 /api/item 的 files[].progress。 */
data class PlaybackProgress(
    val positionSec: Double,
    val durationSec: Double,
    val finished: Boolean,
    val updatedAt: Long,
)

/** 条目级续播点, 对应 /api/items 与 /api/item 的 resume。 */
data class ResumeInfo(
    val fileId: Int,
    val positionSec: Double,
    val durationSec: Double,
    val updatedAt: Long,
)

data class PlaybackSummary(
    val watched: Boolean,
    val resume: ResumeInfo?,
)

data class Facet(
    val value: String,
    val count: Int,
)

/** /api/libraries 的媒体库选项 (id 正整数; name 已 trim, 空名回退 "库 <id>")。 */
data class LibraryOption(
    val id: Int,
    val name: String,
)

data class Facets(
    val type: List<Facet>,
    val tags: List<Facet>,
    val actors: List<Facet>,
    val studios: List<Facet>,
    val labels: List<Facet>,
    val series: List<Facet>,
    val directors: List<Facet>,
    val unscraped: Int,
    val scraped: Int,
    val exhausted: Int,
    val favorites: Int,
    val missingPoster: Int,
    val cracked: Int,
)

data class ItemSummary(
    val key: String,
    val number: String,
    val title: String,
    val contentType: String,
    val contentTypeLabel: String,
    val domain: String,
    val domainLabel: String,
    val releaseDate: String,
    val studio: String,
    val actors: List<String>,
    val tags: List<String>,
    val cracked: Boolean,
    val watched: Boolean,
    val resume: ResumeInfo?,
    val cover: String?,
)

data class ItemsPage(
    val items: List<ItemSummary>,
    val total: Int,
    val limit: Int,
    val offset: Int,
)

/** /api/item 的 files[].media (新端); 旧端没有该字段 → null。 */
data class MediaInfo(
    val videoCodec: String? = null,
    val pixFmt: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val audioCodec: String? = null,
    val profile: String? = null,
    val level: Int? = null,
    val audioProfile: String? = null,
)

/** /api/capabilities; hls=null 表示旧端没有该字段 (0.6.75/.76 需兼容按未声明处理)。 */
data class ServerCapabilities(
    val ffmpeg: Boolean = false,
    val ffprobe: Boolean = false,
    val transcode: Boolean = false,
    val duration: Boolean = false,
    val hls: Boolean? = null,
)

data class MediaFile(
    val id: Int,
    val name: String,
    val size: Long,
    val season: Int?,
    val episode: Int?,
    val url: String,
    val directPlay: Boolean,
    val copyCodecs: String?,
    val transcode: Boolean,
    val durationSec: Double?,
    val progress: PlaybackProgress?,
    /** 新端提供的真实编码/分辨率/音频; 旧端字段缺失时 null。 */
    val media: MediaInfo? = null,
    /** 新端明确 HLS 可用性; null = 旧端字段缺失 (0.6.75/.76 支持 HLS 但无该字段)。 */
    val hls: Boolean? = null,
    val hlsReason: String? = null,
)

data class ItemDetail(
    val key: String,
    val number: String,
    val title: String,
    val titleOriginal: String,
    val contentType: String,
    val contentTypeLabel: String,
    val domain: String,
    val domainLabel: String,
    val releaseDate: String,
    val studio: String,
    val label: String,
    val series: String,
    val directors: List<String>,
    val actors: List<String>,
    val tags: List<String>,
    val cracked: Boolean,
    val plot: String,
    val durationMin: Int?,
    val cover: String?,
    val panorama: String?,
    val watched: Boolean,
    val resume: ResumeInfo?,
    val files: List<MediaFile>,
)

/** POST /playback 的请求体, 与 packages/core/src/lan.ts 的 LanPlaybackPayload 同字段。 */
data class PlaybackPayload(
    val fileId: Int,
    val positionSec: Double,
    val durationSec: Double,
    val finished: Boolean,
)

/** /api/playback-info 的输出流信息 (只读诊断; 旧端 404 时为 null)。 */
data class PlaybackOutputInfo(
    val videoCodec: String? = null,
    val pixFmt: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val audioCodec: String? = null,
    val profile: String? = null,
    val level: Int? = null,
    val audioProfile: String? = null,
    val audioChannels: Int? = null,
)

data class PlaybackEncoderInfo(
    val codec: String? = null,
    val hardware: Boolean = false,
    val label: String? = null,
)

/** 当前播放会话的服务端诊断 (不含 URL/token/路径/ffmpeg 原始错误)。 */
data class ServerPlaybackInfo(
    val source: MediaInfo? = null,
    val mode: String? = null,
    val encoder: PlaybackEncoderInfo? = null,
    val output: PlaybackOutputInfo? = null,
    val speed: Double? = null,
)
