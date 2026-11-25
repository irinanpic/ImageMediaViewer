package com.imagemediaviewer.desktop

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class OpenFileArgs {
  var path: String = ""
  var mimeType: String? = null
  var packageName: String? = null
}

@InvokeArg
class OpenFolderArgs {
  var path: String = ""
}

@InvokeArg
class TrashFileArgs {
  var path: String = ""
}

/**
 * copyImage コマンド用引数
 *
 * 変更理由: Android クリップボードへの画像 URI コピーに必要なファイルパスを受け取るため。
 */
@InvokeArg
class CopyImageArgs {
  var path: String = ""
}

/**
 * shareImageForSearch コマンド用引数
 *
 * 変更理由: 類似画像検索用の共有インテント起動に必要な画像パスおよび対象エンジンIDを受け取るため。
 */
@InvokeArg
class ShareImageForSearchArgs {
  var path: String = ""
  var engineId: String? = null
}

/**
 * Android ネイティブメディア連携プラグイン
 *
 * 変更理由: Android 7+ (API 24+) における FileUriExposedException の回避、
 * FileProvider による安全な content:// URI 生成、OS アプリ選択シート（Intent Chooser）の表示、
 * DocumentsContract を用いた Files アプリ内フォルダのダイレクト表示、
 * Scoped Storage 環境下での確実なファイル削除、および .clip 等の独自形式走査・削除に必要な
 * MANAGE_EXTERNAL_STORAGE（全ファイルアクセス）権限の任意導線を実現するため。
 */
@TauriPlugin
class AndroidMediaPlugin(private val activity: Activity) : Plugin(activity) {

  /**
   * 画像ファイルを既定アプリまたは外部アプリ（CLIP STUDIO PAINT 等）で開く
   *
   * @param invoke Tauri Invoke ハンドラ
   */
  @Command
  fun openFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenFileArgs::class.java)
      if (args.path.isBlank()) {
        invoke.reject("ファイルパスが空です")
        return
      }

      val file = File(args.path)
      if (!file.exists()) {
        invoke.reject("指定されたファイルが存在しません: ${args.path}")
        return
      }

      // FileProvider による安全な content:// URI 生成
      val contentUri: Uri = FileProvider.getUriForFile(
        activity,
        "${activity.packageName}.fileprovider",
        file
      )

      // MIME タイプの判定
      val extension = file.extension.lowercase()
      val detectedMime = when {
        !args.mimeType.isNullOrBlank() -> args.mimeType
        extension == "clip" -> "application/x-clip"
        else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "image/*"
      }

      val viewIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, detectedMime)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }

      // 特定パッケージ名が指定されている場合（Clip Studio Paint 等）
      val targetPackage = args.packageName
      var targetLaunched = false

      if (!targetPackage.isNullOrBlank()) {
        try {
          activity.packageManager.getPackageInfo(targetPackage, 0)
          viewIntent.setPackage(targetPackage)
          activity.startActivity(viewIntent)
          targetLaunched = true
        } catch (_: Exception) {
          Log.i("AndroidMediaPlugin", "Target package not installed or failed: $targetPackage. Falling back to chooser.")
          viewIntent.setPackage(null)
        }
      }

      if (!targetLaunched) {
        // OS 標準の Intent Chooser（アプリ選択シート）を表示
        val chooserTitle = if (extension == "clip") {
          "CLIP STUDIO PAINT または対応アプリを選択"
        } else {
          "画像を開くアプリを選択"
        }

        val chooser = Intent.createChooser(viewIntent, chooserTitle).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(chooser)
      }

      invoke.resolve()
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "openFile failed: ${e.message}", e)
      invoke.reject("ファイルのオープンに失敗しました: ${e.message}")
    }
  }

  /**
   * ファイルが属する親フォルダをシステムファイルマネージャで開く
   *
   * @param invoke Tauri Invoke ハンドラ
   */
  @Command
  fun openFolder(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(OpenFolderArgs::class.java)
      if (args.path.isBlank()) {
        invoke.reject("フォルダパスが空です")
        return
      }

      val file = File(args.path)
      val folder = if (file.isDirectory) file else (file.parentFile ?: file)

      var opened = false

      // 1. DocumentsUI (Android 標準 Files アプリ) によるダイレクトフォルダオープン
      val externalStorage = Environment.getExternalStorageDirectory()
      if (folder.absolutePath.startsWith(externalStorage.absolutePath)) {
        val relPath = folder.absolutePath.removePrefix(externalStorage.absolutePath).trimStart('/')
        // 変更理由: Android DocumentsProvider のドキュメントIDではパス区切りの `/` も `%2F` へエンコードする必要がある
        val encodedRel = Uri.encode(relPath)
        val docUri = Uri.parse("content://com.android.externalstorage.documents/document/primary%3A$encodedRel")

        val docIntent = Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(docUri, "vnd.android.document/directory")
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

        try {
          activity.startActivity(docIntent)
          opened = true
        } catch (e: Exception) {
          Log.i("AndroidMediaPlugin", "DocumentsUI direct folder open not supported: ${e.message}")
        }
      }

      // 2. FileProvider 経由での汎用ファイルマネージャ起動 (resource/folder)
      if (!opened) {
        try {
          val folderUri = FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.fileprovider",
            folder
          )
          val folderIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(folderUri, "resource/folder")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          val chooser = Intent.createChooser(folderIntent, "フォルダを開くアプリを選択").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
          }
          activity.startActivity(chooser)
          opened = true
        } catch (e: Exception) {
          Log.i("AndroidMediaPlugin", "FileProvider folder intent failed: ${e.message}")
        }
      }

      // 3. フォールバック: ストレージ設定の表示
      if (!opened) {
        try {
          val settingsIntent = Intent(Settings.ACTION_INTERNAL_STORAGE_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          activity.startActivity(settingsIntent)
          opened = true
        } catch (_: Exception) {}
      }

      activity.runOnUiThread {
        Toast.makeText(activity, "フォルダ: ${folder.name}", Toast.LENGTH_SHORT).show()
      }

      invoke.resolve()
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "openFolder failed: ${e.message}", e)
      invoke.reject("フォルダの表示に失敗しました: ${e.message}")
    }
  }

  /**
   * ファイルを安全に削除する（Scoped Storage / MediaStore フォールバック対応）
   *
   * @param invoke Tauri Invoke ハンドラ
   */
  @Command
  fun trashFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(TrashFileArgs::class.java)
      if (args.path.isBlank()) {
        invoke.reject("対象ファイルパスが空です")
        return
      }

      val file = File(args.path)
      var deleted = false

      // 1. 通常の File.delete() 試行
      if (file.exists()) {
        deleted = file.delete()
      }

      // 2. 失敗時は MediaStore 経由での削除を試行 (Scoped Storage 対応)
      if (!deleted && file.exists()) {
        try {
          val where = "${MediaStore.MediaColumns.DATA} = ?"
          val whereArgs = arrayOf(file.absolutePath)
          val countImages = activity.contentResolver.delete(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            where,
            whereArgs
          )
          val countFiles = activity.contentResolver.delete(
            MediaStore.Files.getContentUri("external"),
            where,
            whereArgs
          )
          deleted = countImages > 0 || countFiles > 0 || !file.exists()
        } catch (e: Exception) {
          Log.w("AndroidMediaPlugin", "MediaStore delete error: ${e.message}")
        }
      }

      // メディアスキャナー同期（ギャラリーからの除去を反映）
      MediaScannerConnection.scanFile(activity, arrayOf(args.path), null, null)

      if (deleted || !file.exists()) {
        invoke.resolve()
      } else {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
          invoke.reject("ファイルの削除には「すべてのファイルへのアクセス」権限が必要です。フォルダ追加画面またはプラグイン設定画面から許可してください。")
        } else {
          invoke.reject("ファイルの削除権限がありませんでした")
        }
      }
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "trashFile failed: ${e.message}", e)
      invoke.reject("ファイルの削除に失敗しました: ${e.message}")
    }
  }

  /**
   * Android 11+ (API 30+) における「すべてのファイルへのアクセス（MANAGE_EXTERNAL_STORAGE）」権限の付与状態を確認する
   *
   * 変更理由: Scoped Storage 環境下において .clip 等の独自形式ファイルの走査や、
   * 他アプリが作成したファイルの削除が可能かどうかをフロントエンドUIで判定できるようにするため。
   *
   * @param invoke Tauri Invoke ハンドラ
   */
  @Command
  fun checkAllFilesAccess(invoke: Invoke) {
    val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Environment.isExternalStorageManager()
    } else {
      true
    }
    val ret = JSObject()
    ret.put("granted", granted)
    invoke.resolve(ret)
  }

  /**
   * Android 11+ (API 30+) の「すべてのファイルへのアクセス」設定画面を明示的に開く
   *
   * 変更理由: 起動時の強制遷移を廃しつつ、ユーザーが .clip 走査やファイル削除を必要とした際に
   * 任意のボタン操作からスムーズに権限設定画面を開けるようにするため。
   *
   * @param invoke Tauri Invoke ハンドラ
   */
  @Command
  fun requestAllFilesAccess(invoke: Invoke) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        if (!Environment.isExternalStorageManager()) {
          try {
            val intent = Intent(
              Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
              Uri.parse("package:${activity.packageName}")
            ).apply {
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
          } catch (_: Exception) {
            val fallbackIntent = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION).apply {
              addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(fallbackIntent)
          }
        }
        val ret = JSObject()
        ret.put("granted", Environment.isExternalStorageManager())
        invoke.resolve(ret)
      } else {
        val ret = JSObject()
        ret.put("granted", true)
        invoke.resolve(ret)
      }
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "requestAllFilesAccess failed: ${e.message}", e)
      invoke.reject("権限設定画面の起動に失敗しました: ${e.message}")
    }
  }

  /**
   * パス検証および FileProvider 経由の content:// URI 解決を行う共通ヘルパー
   *
   * 変更理由: copyImage と shareImageForSearch でファイル存在確認および URI 生成ロジックを共通化（DRY）するため。
   *
   * @param path 対象ファイルパス
   * @param invoke 検証失敗時に reject を行う Tauri Invoke ハンドラ
   * @return 検証成功時は (File, Uri) のペア、検証失敗時は null（既に invoke.reject 済み）
   */
  private fun resolveContentUri(path: String, invoke: Invoke): Pair<File, Uri>? {
    if (path.isBlank()) {
      invoke.reject("ファイルパスが空です")
      return null
    }

    val file = File(path)
    if (!file.exists()) {
      invoke.reject("指定されたファイルが存在しません: $path")
      return null
    }

    val contentUri: Uri = FileProvider.getUriForFile(
      activity,
      "${activity.packageName}.fileprovider",
      file
    )
    return Pair(file, contentUri)
  }

  /**
   * 画像ファイルを FileProvider 経由の content:// URI としてシステムクリップボードへコピーする
   *
   * 変更理由: Android 環境において画像を他アプリへ貼り付け可能にするため、
   * FileProvider が発行する安全な content:// URI を ClipboardManager へセットする。
   *
   * @param invoke Tauri Invoke ハンドラ（CopyImageArgs を含む）
   * @return なし（結果は invoke.resolve / invoke.reject で通知）
   * @throws SecurityException FileProvider URI 生成やクリップボード操作で権限エラーが発生した場合（catch して reject）
   */
  @Command
  fun copyImage(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(CopyImageArgs::class.java)
      val (_, contentUri) = resolveContentUri(args.path, invoke) ?: return

      val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      if (clipboard == null) {
        invoke.reject("クリップボードサービスを取得できませんでした")
        return
      }

      val clip = ClipData.newUri(activity.contentResolver, "Image", contentUri)
      clipboard.setPrimaryClip(clip)
      invoke.resolve()
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "copyImage failed: ${e.message}", e)
      invoke.reject("クリップボードへの画像コピーに失敗しました: ${e.message}")
    }
  }

  /**
   * 類似画像検索用に画像ファイルを Google Lens または対応アプリへ共有インテントで送信する
   *
   * 変更理由: 直接アップロードによるURL取得ができない場合や未対応エンジン選択時に、
   * Android の Google Lens アプリまたは OS 標準の共有シートへ FileProvider URI 経由で画像を安全に引き渡すため。
   * また、`com.google.ar.lens` 単体アプリが未導入の端末環境において Google アプリ内蔵 Lens
   * （`com.google.android.googlequicksearchbox`）へ段階的にフォールバックし、
   * 各候補で `resolveActivity` により `ACTION_SEND` + 対象 MIME を受理可能か事前確認した上で起動するため。
   *
   * @param invoke Tauri Invoke ハンドラ（ShareImageForSearchArgs を含む）
   * @return なし（結果は invoke.resolve / invoke.reject で通知）
   * @throws Exception Activity 起動や FileProvider URI 生成に失敗した場合（catch して reject）
   */
  @Command
  fun shareImageForSearch(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ShareImageForSearchArgs::class.java)
      val (file, contentUri) = resolveContentUri(args.path, invoke) ?: return

      // 拡張子から MIME タイプを判定（未知の拡張子時は汎用 "image/*" にフォールバック）
      val extension = file.extension.lowercase()
      val detectedMime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "image/*"

      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = detectedMime
        putExtra(Intent.EXTRA_STREAM, contentUri)
        clipData = ClipData.newRawUri("Image", contentUri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }

      // Google Lens 指定またはエンジン未指定時は単体 Lens -> Google アプリ内蔵 Lens の順で起動を試行
      val shouldTryGoogleLens = args.engineId.isNullOrBlank() || args.engineId == "google_lens"
      var targetLaunched = false

      if (shouldTryGoogleLens) {
        val candidatePackages = listOf(
          "com.google.ar.lens",
          "com.google.android.googlequicksearchbox"
        )
        for (pkg in candidatePackages) {
          try {
            sendIntent.setPackage(pkg)
            // ACTION_SEND + detectedMime を実際に受理できるアクティビティが存在するか事前確認する
            if (sendIntent.resolveActivity(activity.packageManager) != null) {
              activity.startActivity(sendIntent)
              Log.i("AndroidMediaPlugin", "shareImageForSearch launched package=$pkg")
              targetLaunched = true
              break
            } else {
              Log.i(
                "AndroidMediaPlugin",
                "shareImageForSearch activity unresolved for package=$pkg (mime=$detectedMime)"
              )
            }
          } catch (e: Exception) {
            Log.w("AndroidMediaPlugin", "shareImageForSearch unavailable or failed for package=$pkg: ${e.message}")
          } finally {
            if (!targetLaunched) {
              // 次候補や OS Chooser フォールバック時にパッケージ制限が残らないよう必ず初期化する
              sendIntent.setPackage(null)
            }
          }
        }
      }

      if (!targetLaunched) {
        sendIntent.setPackage(null)
        val chooser = Intent.createChooser(sendIntent, "類似画像を検索するアプリを選択").apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(chooser)
        Log.i("AndroidMediaPlugin", "shareImageForSearch launched chooser for engine=${args.engineId}")
      }

      invoke.resolve()
    } catch (e: Exception) {
      Log.e("AndroidMediaPlugin", "shareImageForSearch failed: ${e.message}", e)
      invoke.reject("類似画像検索アプリの起動に失敗しました: ${e.message}")
    }
  }
}
