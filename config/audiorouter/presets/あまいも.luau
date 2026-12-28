-- 表示名とチャンネル数は virtual.toml で管理する。
local mixID = "AU WET"
-- AppCapture の groups.json と同じ入力機器を参照する。
local appUID = "dev.amas.appcapture.e68d699f3a9549b6be09c3579e3edf64"
local appID = "coreaudio:" .. appUID

local function physical(ctx, id)
    local d = ctx:device(id)
    if id == ctx.system.input or id == ctx.system.output then
        return d and not d.unavailable and ctx:device(d.resolvedId) or nil
    end
    return d
end

local function selectable(d)
    local uid = d.uid or d.id:gsub("^coreaudio:", "")
    return uid ~= "Koe_UID" and not uid:match("^dev%.amas%.audiorouter%.")
        and not uid:match("^dev%.amas%.appcapture%.")
end

local function source(d)
    return selectable(d) and (d.maxInputChannels or 0) >= 1
end

local function safe(d)
    return selectable(d) and d.safeMonitor == true and (d.maxOutputChannels or 0) >= 1
end

local function monitor(ctx)
    local phones = physical(ctx, ctx.system.output)
    if not phones then return nil, "モニターのみ停止中（出力機器なし）" end
    if not safe(phones) then return nil, "モニターのみ停止中（ヘッドホン未接続）" end
    return ctx:device(ctx.system.output)
end

local function micReady(ctx, p)
    local mic = physical(ctx, p.input_device)
    return mic and not mic.unavailable and source(mic)
end

local function koeReady(ctx)
    local koe = ctx:device("coreaudio:Koe_UID")
    return koe and not koe.unavailable and (koe.maxInputChannels or 0) >= 1 and (koe.maxOutputChannels or 0) >= 1
end

return {
    version = 1,
    title = "あまいも",
    scene_only = true,
    params = function(ctx)
        local fields = {
            input_device = {
                type = "device", label = "マイク", direction = "input", order = -2,
                choices = {{ id = "@none", label = "入力なし" }},
                default = "@none", disconnected = "@none", accept = function(d) return d.id ~= ctx.system.input and source(d) end,
            },
            pitch = {
                label = "Pitch", group = "声質", order = 1, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            formant = {
                label = "Formant", group = "声質", order = 2, widget = "knob", visible = false,
                type = "number", unit = "st", min = -12, max = 12, step = 0.1, default = 0,
            },
            pc_mix_db = {
                label = "アプリ音声のゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
            pc_mix_mute = { label = "アプリ音声をミュート", type = "boolean", default = false, visible = false },
            stereo_mic = {
                label = "マイクの左右を合成", type = "boolean", default = false, visible = false,
            },
            send_db = {
                label = "入力ゲイン", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
            send_mute = { label = "入力をミュート", type = "boolean", default = false, visible = false },
            return_mute = { label = "出力をミュート", type = "boolean", default = false, visible = false },
            monitor_db = {
                label = "出力ゲイン", widget = "gain", visible = false, type = "number", unit = "dB",
                min = -60, max = 20, step = 0.5, default = 0,
            },
        }
        fields.voice_solo_db = {
            label = "Koe → AU WET のゲイン", visible = false, type = "number", unit = "dB",
            min = -60, max = 20, step = 0.5, default = 0,
        }
        fields.voice_mix_mute = { label = "Koe → AU WET をミュート", type = "boolean", default = false, visible = false }
        return fields
    end,
    form = function(ctx, p)
        local output, reason = monitor(ctx)
        local inputMessage
        if p.input_device == "@none" then
            output, reason = nil, nil
        elseif not micReady(ctx, p) then
            inputMessage = physical(ctx, p.input_device) and "入力にはマイクを選択してください" or "マイクが未接続です"
        elseif not output then
            inputMessage = reason
        end
        return {
            input_device = { reason = inputMessage },
            return_mute = { enabled = output ~= nil, reason = reason },
            monitor_db = { enabled = output ~= nil, reason = reason },
        }
    end,
    build = function(ctx, p)
        local g = ctx:graph({ sample_rate = 48000, buffer = 15 })
        local mix = g:virtual(mixID)
        local stereoMix = false
        for _, d in ipairs(ctx.virtualDevices) do
            if d.id == mix and d.channels >= 2 then stereoMix = true end
        end
        if stereoMix then
            g:route("pc_mix", ctx:input("app_audio", appID), mix, {
                channels = {{1, 1}, {2, 2}}, gain_db = g:bind("pc_mix_db"), mute = g:bind("pc_mix_mute"),
            })
        else
            g:inactive("pc_mix", "AU WET のステレオ出力が使えません")
        end
        if p.input_device == "@none" then return g end
        if not micReady(ctx, p) then
            g:inactive("send", "選択したマイクが未接続のためミュート中")
            return g
        end
        if not koeReady(ctx) then
            g:inactive("send", "Koe が見つかりません")
            return g
        end
        local centered = {{1, 1}, {1, 2}}
        local output, reason = monitor(ctx)
        local fx = g:processor("voice_fx", {
            device = "Koe", uid = "Koe_UID",
            monitor = output and "auto" or "off",
            params = { pitch = g:bind("pitch"), formant = g:bind("formant") },
        })
        local stereo = p.stereo_mic and physical(ctx, p.input_device).maxInputChannels >= 2
        g:route("send", ctx:input("headset_mic", p.input_device), fx.playback, {
            channels = stereo and {{1, 1}, {2, 1}} or {{1, 1}},
            gain_db = g:bind("send_db"), mute = g:bind("send_mute"),
        })
        if stereoMix then
            g:route("voice_mix", fx.capture, mix, {
                channels = centered, gain_db = g:bind("voice_solo_db"),
                mute = g:bind("voice_mix_mute"),
            })
        else
            g:inactive("voice_mix","AU WET のステレオ出力が使えません")
        end
        if not output then
            g:inactive("return", reason)
            return g
        end
        g:route("return", fx.capture, ctx.system.output, {
            channels = output.maxOutputChannels >= 2 and centered or {{1, 1}},
            gain_db = g:bind("monitor_db"), mute = g:bind("return_mute"),
        })
        return g
    end,
}
