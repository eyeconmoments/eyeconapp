// Lightroom's looser requests ("make these warmer", "get rid of the bad ones") and culling, worked out by Gemini.
// A request sends the words only. Culling sends small copies of the pictures. Needs the key saved from the
// Lightroom menu or the Premiere panel. Gemini can only choose from the commands below; anything else is dropped.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace EyeconVoice
{
    public static class Assistant
    {
        const string Model = "gemini-3.8-flash";
        static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };

        public class Problem : Exception { public Problem(string message) : base(message) { } }

        static string Key()
        {
            string file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"EyeconVoiceEditor\gemini-key.txt");
            string key = File.Exists(file) ? File.ReadAllText(file).Trim() : "";
            if (key.Length == 0) { throw new Problem("Add your Gemini key first: File, Plug-in Extras, Gemini key"); }
            return key;
        }

        // ---- "make these a bit warmer" to ["quick edit", "temperature", "plus plus"]
        const string RequestRules =
            "You control Adobe Lightroom Classic for a wedding photographer who is speaking to you. The text is what a speech engine heard, so a word may be wrong. " +
            "Work out what they are trying to achieve, even if they say it loosely, and answer with the commands that do it, in order. Use only commands from the list, spelled exactly.\n" +
            "- To change a slider, say its name, then plus or minus once for each step: \"exposure\", \"plus plus\". A step is 0.1 of exposure, 200 kelvin of temperature and 5 of anything else. \"A bit\" is 2 or 3 steps, no amount is 3, \"a lot\" is 6 to 8. Never more than 10 in one command.\n" +
            "- Sliders normally change the picture in front. For several pictures (these, all of them), first \"select all\" if they mean every picture, then \"quick edit\".\n" +
            "- Warmer is temperature plus, cooler is temperature minus. Darker is exposure minus.\n" +
            "- \"cull these pictures\" sorts the good from the bad by itself. It covers getting rid of blurry pictures, closed eyes or duplicates.\n" +
            "- If it isn't a request about the pictures, or the commands can't do it, return no commands and say why in `say`, in at most eight words.";

        public static List<string> Commands(string request, string[] phrases, Regex allowed)
        {
            var list = phrases.Select(p => p.Contains("*") ? p.Split('*')[0].Replace("|", ", ") + " (repeat the word for more)" : p).Where(p => !p.StartsWith("activate "));
            var schema = Map("type", "object", "properties", Map(
                "commands", Map("type", "array", "items", Map("type", "string")),
                "say", Map("type", "string")), "required", new[] { "commands", "say" });
            var parts = new object[] { Map("text", "Commands:\n" + string.Join("\n", list) + "\n\nHeard: " + request) };
            return ReadCommands(Ask(RequestRules, parts, schema), allowed);
        }

        public static List<string> ReadCommands(string answer, Regex allowed)
        {
            var reply = Read(answer);
            var commands = Items(reply, "commands").Select(c => Convert.ToString(c).Trim().ToLowerInvariant()).ToList();
            // All or nothing: half a request done is worse than none.
            if (commands.Count > 30 || commands.Any(c => !allowed.IsMatch(c) || c == "stop listening")) { throw new Problem("I couldn't turn that into edits"); }
            if (commands.Count == 0)
            {
                string say = Convert.ToString(reply.ContainsKey("say") ? reply["say"] : "");
                throw new Problem(say.Length > 0 ? say : "I couldn't turn that into edits");
            }
            return commands;
        }

        // ---- culling
        const string CullRules =
            "You are culling a wedding photographer's pictures, given in the order they were taken. Give every picture a verdict.\n" +
            "- reject: clearly unusable (main subject out of focus or badly shaken, main person's eyes shut or mid-blink, an accidental or test shot, exposure beyond saving), or a near-duplicate of a better picture in this set.\n" +
            "- pick: a strong picture to deliver: sharp, good expressions, a real moment, or the best of a group of near-duplicates.\n" +
            "- keep: usable but not special, or you aren't sure.\n" +
            "In a group of near-duplicates pick at most one or two and never reject them all. Blur, silhouettes and dark scenes that look deliberate are not faults, and closed eyes are fine in a kiss, a prayer or a laugh. " +
            "These are small copies, so don't reject for slight softness. Never reject the only picture of a moment unless it is unusable. When in doubt, keep.";

        // One verdict for each file, in order: 1 pick, 0 keep, -1 reject.
        public static int[] Cull(string[] files)
        {
            var parts = new List<object>();
            for (int i = 0; i < files.Length; i++)
            {
                parts.Add(Map("text", "Picture " + (i + 1)));
                parts.Add(Map("inlineData", Map("mimeType", "image/jpeg", "data", Convert.ToBase64String(File.ReadAllBytes(files[i])))));
            }
            var schema = Map("type", "object", "properties", Map("pictures", Map("type", "array", "items", Map(
                "type", "object", "properties", Map("number", Map("type", "integer"), "verdict", Map("type", "string", "enum", new[] { "pick", "keep", "reject" })),
                "required", new[] { "number", "verdict" }))), "required", new[] { "pictures" });
            return ReadVerdicts(Ask(CullRules, parts.ToArray(), schema), files.Length);
        }

        public static int[] ReadVerdicts(string answer, int count)
        {
            var verdicts = new int[count];   // a picture it forgot stays as it is
            foreach (var item in Items(Read(answer), "pictures").OfType<Dictionary<string, object>>())
            {
                if (!item.ContainsKey("number") || !item.ContainsKey("verdict")) { continue; }
                int number = Convert.ToInt32(item["number"]);
                if (number < 1 || number > count) { throw new Problem("Gemini mixed up the pictures"); }
                string verdict = Convert.ToString(item["verdict"]);
                verdicts[number - 1] = verdict == "pick" ? 1 : verdict == "reject" ? -1 : 0;
            }
            return verdicts;
        }

        // ---- talking to Gemini
        static Dictionary<string, object> Map(params object[] pairs)
        {
            var map = new Dictionary<string, object>();
            for (int i = 0; i < pairs.Length; i += 2) { map[(string)pairs[i]] = pairs[i + 1]; }
            return map;
        }

        static JavaScriptSerializer Json() { return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }; }

        static Dictionary<string, object> Read(string text)
        {
            try { return Json().Deserialize<Dictionary<string, object>>(text) ?? new Dictionary<string, object>(); }
            catch (ArgumentException) { throw new Problem("Gemini gave an unclear answer, please try again"); }
            catch (InvalidOperationException) { throw new Problem("Gemini gave an unclear answer, please try again"); }
        }

        static IEnumerable<object> Items(Dictionary<string, object> map, string name)
        {
            object list;
            return map.TryGetValue(name, out list) && list is IEnumerable && !(list is string) ? ((IEnumerable)list).Cast<object>() : new object[0];
        }

        static string Ask(string rules, object[] parts, object schema)
        {
            string key = Key();
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            string body = Json().Serialize(Map(
                "systemInstruction", Map("parts", new[] { Map("text", rules) }),
                "contents", new[] { Map("role", "user", "parts", parts) },
                "generationConfig", Map("responseMimeType", "application/json", "responseJsonSchema", schema, "thinkingConfig", Map("thinkingLevel", "LOW"))));
            for (int attempt = 1; ; attempt++)
            {
                var request = new HttpRequestMessage(HttpMethod.Post, "https://generativelanguage.googleapis.com/v1beta/models/" + Model + ":generateContent");
                request.Headers.Add("x-goog-api-key", key);
                request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                HttpResponseMessage response;
                string text;
                try
                {
                    response = http.SendAsync(request).Result;
                    text = response.Content.ReadAsStringAsync().Result;
                }
                catch (AggregateException) { throw new Problem("Could not reach Gemini. Check the internet"); }
                int status = (int)response.StatusCode;
                if ((status == 429 || status == 503) && attempt < 4) { Task.Delay(attempt * 8000).Wait(); continue; }
                if (status == 429) { throw new Problem("Gemini's limit is used up for now"); }
                if (status == 401 || status == 403 || (status == 400 && text.IndexOf("api key", StringComparison.OrdinalIgnoreCase) >= 0)) { throw new Problem("Gemini did not accept the key"); }
                if (status != 200) { throw new Problem("Gemini had a problem (" + status + ")"); }
                return Answer(text);
            }
        }

        static string Answer(string reply)
        {
            var candidate = Items(Read(reply), "candidates").OfType<Dictionary<string, object>>().FirstOrDefault();
            var content = candidate != null && candidate.ContainsKey("content") ? candidate["content"] as Dictionary<string, object> : null;
            if (content == null) { throw new Problem("Gemini would not answer that"); }
            return string.Concat(Items(content, "parts").OfType<Dictionary<string, object>>()
                .Where(p => p.ContainsKey("text") && !p.ContainsKey("thought")).Select(p => Convert.ToString(p["text"])));
        }
    }
}
