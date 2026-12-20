// Shrinkray applies the build-size fixes you picked, then builds the project for WebGL.
// Shrinkray copies this file into Assets/ShrinkrayTemp before it starts Unity in batch mode and
// deletes it when Unity exits. It records every setting it changes, so Shrinkray can undo them.
//
// Settings that differ between Unity versions are set through reflection, so the file compiles
// on every version from 2020.3 on; a setting the version doesn't have is reported as skipped.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace Shrinkray.Editor
{
    [Serializable]
    public class Change
    {
        public string kind = "";
        public string path = "";
        public string value = "";
        public string value2 = "";
        public float number;
        public float number2;
        public bool flag;
        public bool flag2;
    }

    [Serializable]
    public class Request
    {
        /// "apply" records an undo file; "revert" applies one.
        public string mode = "apply";
        public bool build;
        public string outputPath = "";
        public string resultPath = "";
        public string undoPath = "";
        public Change[] changes = new Change[0];
    }

    [Serializable]
    public class ChangeList
    {
        public Change[] changes = new Change[0];
    }

    [Serializable]
    public class Result
    {
        public bool ok;
        public string error = "";
        public string[] applied = new string[0];
        public string[] skipped = new string[0];
        public string outputPath = "";
        public string unityVersion = "";
        public double buildSeconds;
        public string undoPath = "";
    }

    public static class ShrinkrayRunner
    {
        const string Platform = "WebGL";

        static readonly List<string> applied = new List<string>();
        static readonly List<string> skipped = new List<string>();
        static readonly List<Change> undo = new List<Change>();
        static readonly HashSet<string> recorded = new HashSet<string>();

        public static void Run()
        {
            var result = new Result { unityVersion = Application.unityVersion };
            Request request = null;
            try
            {
                var requestPath = Arg("-shrinkrayRequest");
                if (string.IsNullOrEmpty(requestPath)) throw new Exception("Unity was started without -shrinkrayRequest.");
                request = JsonUtility.FromJson<Request>(File.ReadAllText(requestPath));
                Log("Changing " + request.changes.Length + " setting(s)");
                try
                {
                    ApplyAll(request.changes);
                }
                finally
                {
                    if (request.mode == "apply" && !string.IsNullOrEmpty(request.undoPath) && undo.Count > 0)
                    {
                        File.WriteAllText(request.undoPath, JsonUtility.ToJson(new ChangeList { changes = undo.ToArray() }, true));
                        result.undoPath = request.undoPath;
                    }
                }
                if (request.build) Build(request, result);
                result.ok = string.IsNullOrEmpty(result.error);
            }
            catch (Exception e)
            {
                result.ok = false;
                result.error = e.Message;
                Debug.LogException(e);
            }
            finally
            {
                result.applied = applied.ToArray();
                result.skipped = skipped.ToArray();
                if (request != null && !string.IsNullOrEmpty(request.resultPath))
                    File.WriteAllText(request.resultPath, JsonUtility.ToJson(result, true));
            }
            Log(result.ok ? "Done" : "Failed: " + result.error);
            if (!result.ok) EditorApplication.Exit(1);
        }

        // ------------------------------------------------------------ applying

        static void ApplyAll(Change[] changes)
        {
            foreach (var c in changes.Where(c => c.kind == "player")) Player(c);
            var assets = changes.Where(c => c.kind != "player").ToList();
            if (assets.Count > 0)
            {
                Log("Updating import settings of " + assets.Count + " asset(s)");
                AssetDatabase.StartAssetEditing();
                try
                {
                    foreach (var c in assets)
                    {
                        try
                        {
                            Asset(c);
                        }
                        catch (Exception e)
                        {
                            skipped.Add(c.path + ": " + e.Message);
                        }
                    }
                }
                finally
                {
                    // Reimports everything that changed in one go.
                    AssetDatabase.StopAssetEditing();
                }
            }
            AssetDatabase.SaveAssets();
        }

        static void Asset(Change c)
        {
            switch (c.kind)
            {
                case "texture": Texture(c); break;
                case "textureRestore": TextureRestore(c); break;
                case "audio": Audio(c); break;
                case "audioRestore": AudioRestore(c); break;
                case "model": Model(c); break;
                case "modelRestore": ModelRestore(c); break;
                default: skipped.Add(c.path + ": unknown change " + c.kind); break;
            }
        }

        static void Record(string key, Change before)
        {
            if (recorded.Add(key)) undo.Add(before);
        }

        // ------------------------------------------------------------ player settings

        static void Player(Change c)
        {
            var name = c.value;
            string before;
            try
            {
                before = GetPlayer(name);
            }
            catch (Exception e)
            {
                skipped.Add(Label(name) + ": " + Inner(e).Message);
                return;
            }
            if (before == null)
            {
                skipped.Add(Label(name) + ": not in Unity " + Application.unityVersion);
                return;
            }
            if (string.Equals(before, c.value2, StringComparison.OrdinalIgnoreCase))
            {
                skipped.Add(Label(name) + " is already " + c.value2);
                return;
            }
            string after;
            try
            {
                after = SetPlayer(name, c.value2);
            }
            catch (Exception e)
            {
                skipped.Add(Label(name) + ": " + Inner(e).Message);
                return;
            }
            if (after == null)
            {
                skipped.Add(Label(name) + ": Unity " + Application.unityVersion + " can't set " + c.value2);
                return;
            }
            if (string.Equals(after, before, StringComparison.OrdinalIgnoreCase))
            {
                // Unity ignored it: the splash screen on a Personal plan before Unity 6, for one.
                // It may still have saved the new value underneath, so write the old one back.
                try { SetPlayer(name, before); } catch { }
                skipped.Add(Label(name) + ": Unity kept it at " + before);
                return;
            }
            Record("player:" + name, new Change { kind = "player", value = name, value2 = before });
            applied.Add(Label(name) + ": " + before + " → " + after);
        }

        static string Label(string name)
        {
            switch (name)
            {
                case "compressionFormat": return "Compression Format";
                case "decompressionFallback": return "Decompression Fallback";
                case "development": return "Development Build";
                case "debugSymbols": return "Debug Symbols";
                case "strippingLevel": return "Managed Stripping Level";
                case "codeOptimization": return "Code Optimization";
                case "il2cppCodeGeneration": return "IL2CPP Code Generation";
                case "exceptionSupport": return "Enable Exceptions";
                case "splashScreen": return "Show Splash Screen";
                default: return name;
            }
        }

        /// The setting's current value as text, or null when this Unity version doesn't have it.
        static string GetPlayer(string name)
        {
            switch (name)
            {
                case "compressionFormat": return PlayerSettings.WebGL.compressionFormat.ToString();
                case "decompressionFallback": return PlayerSettings.WebGL.decompressionFallback.ToString();
                case "development": return EditorUserBuildSettings.development.ToString();
                case "exceptionSupport": return PlayerSettings.WebGL.exceptionSupport.ToString();
                case "splashScreen": return PlayerSettings.SplashScreen.show.ToString();
                case "debugSymbols":
                {
                    var mode = typeof(PlayerSettings.WebGL).GetProperty("debugSymbolMode", BindingFlags.Public | BindingFlags.Static);
                    if (mode != null) return mode.GetValue(null, null).ToString();
                    var old = typeof(PlayerSettings.WebGL).GetProperty("debugSymbols", BindingFlags.Public | BindingFlags.Static);
                    return old == null ? null : ((bool)old.GetValue(null, null) ? "On" : "Off");
                }
                case "strippingLevel":
                {
                    var get = WebGLMethod(typeof(PlayerSettings), "GetManagedStrippingLevel", 1);
                    return get == null ? null : get.Invoke(null, new[] { WebGLTarget(get.GetParameters()[0].ParameterType) }).ToString();
                }
                case "il2cppCodeGeneration":
                {
                    var get = WebGLMethod(typeof(PlayerSettings), "GetIl2CppCodeGeneration", 1);
                    if (get != null) return get.Invoke(null, new[] { WebGLTarget(get.GetParameters()[0].ParameterType) }).ToString();
                    var prop = typeof(EditorUserBuildSettings).GetProperty("il2CppCodeGeneration", BindingFlags.Public | BindingFlags.Static);
                    return prop == null ? null : prop.GetValue(null, null).ToString();
                }
                case "codeOptimization":
                {
                    var prop = CodeOptimization();
                    return prop == null ? null : prop.GetValue(null, null).ToString();
                }
                default:
                    throw new Exception("unknown setting");
            }
        }

        /// Sets the setting; returns the value it now has, or null when it can't be set.
        static string SetPlayer(string name, string value)
        {
            switch (name)
            {
                case "compressionFormat":
                    PlayerSettings.WebGL.compressionFormat = (WebGLCompressionFormat)Enum.Parse(typeof(WebGLCompressionFormat), value, true);
                    return PlayerSettings.WebGL.compressionFormat.ToString();
                case "decompressionFallback":
                    PlayerSettings.WebGL.decompressionFallback = bool.Parse(value);
                    return PlayerSettings.WebGL.decompressionFallback.ToString();
                case "development":
                    EditorUserBuildSettings.development = bool.Parse(value);
                    return EditorUserBuildSettings.development.ToString();
                case "exceptionSupport":
                    PlayerSettings.WebGL.exceptionSupport = (WebGLExceptionSupport)Enum.Parse(typeof(WebGLExceptionSupport), value, true);
                    return PlayerSettings.WebGL.exceptionSupport.ToString();
                case "splashScreen":
                    PlayerSettings.SplashScreen.show = bool.Parse(value);
                    return PlayerSettings.SplashScreen.show.ToString();
                case "debugSymbols":
                {
                    var mode = typeof(PlayerSettings.WebGL).GetProperty("debugSymbolMode", BindingFlags.Public | BindingFlags.Static);
                    if (mode != null) return SetEnum(mode, value);
                    var old = typeof(PlayerSettings.WebGL).GetProperty("debugSymbols", BindingFlags.Public | BindingFlags.Static);
                    if (old == null) return null;
                    old.SetValue(null, value != "Off", null);
                    return value == "Off" ? "Off" : "On";
                }
                case "strippingLevel":
                {
                    var set = WebGLMethod(typeof(PlayerSettings), "SetManagedStrippingLevel", 2);
                    if (set == null) return null;
                    var p = set.GetParameters();
                    set.Invoke(null, new[] { WebGLTarget(p[0].ParameterType), Enum.Parse(p[1].ParameterType, value, true) });
                    return GetPlayer(name);
                }
                case "il2cppCodeGeneration":
                {
                    var set = WebGLMethod(typeof(PlayerSettings), "SetIl2CppCodeGeneration", 2);
                    if (set != null)
                    {
                        var p = set.GetParameters();
                        set.Invoke(null, new[] { WebGLTarget(p[0].ParameterType), Enum.Parse(p[1].ParameterType, value, true) });
                        return GetPlayer(name);
                    }
                    var prop = typeof(EditorUserBuildSettings).GetProperty("il2CppCodeGeneration", BindingFlags.Public | BindingFlags.Static);
                    return prop == null ? null : SetEnum(prop, value);
                }
                case "codeOptimization":
                {
                    var prop = CodeOptimization();
                    if (prop == null) return null;
                    // Older versions have Disk Size but not the LTO variant.
                    if (value == "DiskSizeLTO" && !Enum.GetNames(prop.PropertyType).Contains("DiskSizeLTO")) value = "DiskSize";
                    return SetEnum(prop, value);
                }
                default:
                    throw new Exception("unknown setting");
            }
        }

        static string SetEnum(PropertyInfo prop, string value)
        {
            var name = Enum.GetNames(prop.PropertyType).FirstOrDefault(n => string.Equals(n, value, StringComparison.OrdinalIgnoreCase));
            if (name == null) return null;
            prop.SetValue(null, Enum.Parse(prop.PropertyType, name), null);
            return prop.GetValue(null, null).ToString();
        }

        /// The WebGL build settings' Code Optimization (Unity 2021.2+), from the WebGL module.
        static PropertyInfo CodeOptimization()
        {
            foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                Type type;
                try
                {
                    type = assembly.GetType("UnityEditor.WebGL.UserBuildSettings");
                }
                catch
                {
                    continue;
                }
                var prop = type?.GetProperty("codeOptimization", BindingFlags.Public | BindingFlags.Static);
                if (prop != null && prop.PropertyType.IsEnum && prop.CanWrite) return prop;
            }
            return null;
        }

        /// The overload taking NamedBuildTarget (2021.2+) when there is one, else BuildTargetGroup.
        static MethodInfo WebGLMethod(Type type, string name, int parameters)
        {
            var methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static)
                .Where(m => m.Name == name && m.GetParameters().Length == parameters)
                .ToList();
            return methods.FirstOrDefault(m => m.GetParameters()[0].ParameterType.Name == "NamedBuildTarget")
                ?? methods.FirstOrDefault(m => m.GetParameters()[0].ParameterType == typeof(BuildTargetGroup));
        }

        static object WebGLTarget(Type type)
        {
            if (type == typeof(BuildTargetGroup)) return BuildTargetGroup.WebGL;
            var webgl = type.GetProperty("WebGL", BindingFlags.Public | BindingFlags.Static);
            if (webgl != null) return webgl.GetValue(null, null);
            var field = type.GetField("WebGL", BindingFlags.Public | BindingFlags.Static);
            if (field != null) return field.GetValue(null);
            throw new Exception("no WebGL target in " + type.Name);
        }

        // ------------------------------------------------------------ textures

        static void Texture(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as TextureImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not a texture with import settings");
                return;
            }
            var settings = importer.GetPlatformTextureSettings(Platform);
            var before = new Change
            {
                kind = "textureRestore",
                path = c.path,
                flag = settings.overridden,
                number = settings.maxTextureSize,
                flag2 = settings.crunchedCompression,
                number2 = settings.compressionQuality,
                value = settings.format.ToString(),
                value2 = settings.textureCompression.ToString(),
            };
            if (!settings.overridden)
            {
                // Start the WebGL override from the texture's default settings.
                var d = importer.GetDefaultPlatformTextureSettings();
                settings.maxTextureSize = d.maxTextureSize;
                settings.format = d.format;
                settings.textureCompression = d.textureCompression;
                settings.crunchedCompression = d.crunchedCompression;
                settings.compressionQuality = d.compressionQuality;
                settings.resizeAlgorithm = d.resizeAlgorithm;
            }
            var done = new List<string>();
            if (c.number > 0 && c.number < settings.maxTextureSize)
            {
                done.Add("Max Size " + settings.maxTextureSize + " → " + (int)c.number);
                settings.maxTextureSize = (int)c.number;
            }
            if (c.flag && !settings.crunchedCompression)
            {
                if (settings.textureCompression == TextureImporterCompression.Uncompressed)
                {
                    settings.textureCompression = TextureImporterCompression.Compressed;
                    settings.format = TextureImporterFormat.Automatic;
                    done.Add("compressed");
                }
                settings.crunchedCompression = true;
                settings.compressionQuality = 50;
                done.Add("Crunch on");
            }
            if (done.Count == 0)
            {
                skipped.Add(c.path + ": already small enough");
                return;
            }
            Record("texture:" + c.path, before);
            settings.name = Platform;
            settings.overridden = true;
            importer.SetPlatformTextureSettings(settings);
            importer.SaveAndReimport();
            applied.Add(c.path + ": " + string.Join(", ", done.ToArray()));
        }

        static void TextureRestore(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as TextureImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not found");
                return;
            }
            var settings = importer.GetPlatformTextureSettings(Platform);
            // Every value, also when the override was off, so the .meta file ends up as it was.
            settings.name = Platform;
            settings.overridden = c.flag;
            settings.maxTextureSize = (int)c.number;
            settings.crunchedCompression = c.flag2;
            settings.compressionQuality = (int)c.number2;
            settings.format = (TextureImporterFormat)Enum.Parse(typeof(TextureImporterFormat), c.value);
            settings.textureCompression = (TextureImporterCompression)Enum.Parse(typeof(TextureImporterCompression), c.value2);
            importer.SetPlatformTextureSettings(settings);
            importer.SaveAndReimport();
            applied.Add(c.path + ": restored");
        }

        // ------------------------------------------------------------ audio

        static void Audio(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as AudioImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not an audio clip with import settings");
                return;
            }
            // Unity has no WebGL override for audio (it refuses one), so a WebGL build uses the
            // clip's default settings. An override for WebGL is used if a later Unity has one.
            var hasOverride = importer.ContainsSampleSettingsOverride(Platform);
            var settings = hasOverride ? importer.GetOverrideSampleSettings(Platform) : importer.defaultSampleSettings;
            var before = new Change
            {
                kind = "audioRestore",
                path = c.path,
                flag = hasOverride,
                number = settings.quality,
                value = settings.sampleRateSetting.ToString(),
                value2 = hasOverride ? "override" : "default",
                flag2 = importer.forceToMono,
            };
            var done = new List<string>();
            var quality = c.number / 100f;
            if (c.number > 0 && quality < settings.quality - 0.005f)
            {
                done.Add("quality " + Mathf.RoundToInt(settings.quality * 100) + "% → " + Mathf.RoundToInt(quality * 100) + "%");
                settings.quality = quality;
            }
            if (done.Count > 0 && settings.sampleRateSetting == AudioSampleRateSetting.PreserveSampleRate)
            {
                settings.sampleRateSetting = AudioSampleRateSetting.OptimizeSampleRate;
                done.Add("Optimize Sample Rate");
            }
            var mono = c.flag && !importer.forceToMono;
            if (mono) done.Add("Force To Mono");
            if (done.Count == 0)
            {
                skipped.Add(c.path + ": already small enough");
                return;
            }
            if (hasOverride) importer.SetOverrideSampleSettings(Platform, settings);
            else importer.defaultSampleSettings = settings;
            if (!hasOverride) done.Add("for every platform");
            Record("audio:" + c.path, before);
            if (mono) importer.forceToMono = true;
            importer.SaveAndReimport();
            applied.Add(c.path + ": " + string.Join(", ", done.ToArray()));
        }

        static void AudioRestore(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as AudioImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not found");
                return;
            }
            var onOverride = c.value2 == "override";
            var settings = onOverride ? importer.GetOverrideSampleSettings(Platform) : importer.defaultSampleSettings;
            settings.quality = c.number;
            settings.sampleRateSetting = (AudioSampleRateSetting)Enum.Parse(typeof(AudioSampleRateSetting), c.value);
            if (onOverride) importer.SetOverrideSampleSettings(Platform, settings);
            else importer.defaultSampleSettings = settings;
            importer.forceToMono = c.flag2;
            importer.SaveAndReimport();
            applied.Add(c.path + ": restored");
        }

        // ------------------------------------------------------------ models

        static void Model(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as ModelImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not a model file");
                return;
            }
            var before = new Change
            {
                kind = "modelRestore",
                path = c.path,
                value = importer.meshCompression.ToString(),
                flag = importer.isReadable,
                value2 = importer.animationCompression.ToString(),
            };
            var done = new List<string>();
            if (!string.IsNullOrEmpty(c.value))
            {
                var level = (ModelImporterMeshCompression)Enum.Parse(typeof(ModelImporterMeshCompression), c.value, true);
                if (importer.meshCompression < level)
                {
                    done.Add("Mesh Compression " + importer.meshCompression + " → " + level);
                    importer.meshCompression = level;
                }
            }
            if (c.flag && importer.isReadable)
            {
                importer.isReadable = false;
                done.Add("Read/Write off");
            }
            if (!string.IsNullOrEmpty(c.value2) && importer.importAnimation)
            {
                var compression = (ModelImporterAnimationCompression)Enum.Parse(typeof(ModelImporterAnimationCompression), c.value2, true);
                if (importer.animationCompression != compression)
                {
                    done.Add("Anim. Compression " + importer.animationCompression + " → " + compression);
                    importer.animationCompression = compression;
                }
            }
            if (done.Count == 0)
            {
                skipped.Add(c.path + ": nothing to change");
                return;
            }
            Record("model:" + c.path, before);
            importer.SaveAndReimport();
            applied.Add(c.path + ": " + string.Join(", ", done.ToArray()));
        }

        static void ModelRestore(Change c)
        {
            var importer = AssetImporter.GetAtPath(c.path) as ModelImporter;
            if (importer == null)
            {
                skipped.Add(c.path + ": not found");
                return;
            }
            importer.meshCompression = (ModelImporterMeshCompression)Enum.Parse(typeof(ModelImporterMeshCompression), c.value);
            importer.isReadable = c.flag;
            importer.animationCompression = (ModelImporterAnimationCompression)Enum.Parse(typeof(ModelImporterAnimationCompression), c.value2);
            importer.SaveAndReimport();
            applied.Add(c.path + ": restored");
        }

        // ------------------------------------------------------------ building

        static void Build(Request request, Result result)
        {
            var scenes = EditorBuildSettings.scenes.Where(s => s.enabled).Select(s => s.path).ToArray();
            if (scenes.Length == 0)
            {
                result.error = "The project has no scenes in Build Settings. Add them in Unity, then try again.";
                return;
            }
            Log("Building " + scenes.Length + " scene(s) for WebGL");
            var started = DateTime.UtcNow;
            var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
            {
                scenes = scenes,
                locationPathName = request.outputPath,
                target = BuildTarget.WebGL,
                targetGroup = BuildTargetGroup.WebGL,
                options = EditorUserBuildSettings.development ? BuildOptions.Development : BuildOptions.None,
            });
            result.buildSeconds = (DateTime.UtcNow - started).TotalSeconds;
            if (report.summary.result != BuildResult.Succeeded)
            {
                result.error = "The build " + report.summary.result.ToString().ToLowerInvariant() + ". " + FirstError(report);
                return;
            }
            result.outputPath = request.outputPath;
        }

        static string FirstError(BuildReport report)
        {
            foreach (var step in report.steps)
                foreach (var message in step.messages)
                    if (message.type == LogType.Error || message.type == LogType.Exception)
                        return message.content.Split('\n')[0];
            return "Unity's log has the details.";
        }

        // ------------------------------------------------------------ helpers

        static string Arg(string name)
        {
            var args = Environment.GetCommandLineArgs();
            for (var i = 0; i < args.Length - 1; i++)
                if (args[i] == name) return args[i + 1];
            return null;
        }

        static Exception Inner(Exception e)
        {
            return e is TargetInvocationException && e.InnerException != null ? e.InnerException : e;
        }

        static void Log(string message)
        {
            Debug.LogFormat(LogType.Log, LogOption.NoStacktrace, null, "{0}", "[Shrinkray] " + message);
        }
    }
}
