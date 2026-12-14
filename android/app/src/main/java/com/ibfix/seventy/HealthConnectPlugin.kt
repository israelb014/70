package com.ibfix.seventy

import androidx.activity.result.ActivityResult
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.NutritionRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.units.Energy
import androidx.health.connect.client.units.Mass
import androidx.health.connect.client.records.Record
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.request.AggregateGroupByPeriodRequest
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDateTime
import java.time.Period
import java.time.ZoneId
import kotlin.reflect.KClass

/**
 * Health Connect access for "70". Reads daily steps, sleep sessions and cycling exercise sessions (with their
 * distance). Writes only the app's own entries: meals (NutritionRecord: kcal + protein) and strength workouts
 * (ExerciseSession STRENGTH_TRAINING), keyed by clientRecordId "70-…" so writes are idempotent upserts.
 * Steps, sleep and cycling are never written (they come from Garmin). Nothing leaves the phone.
 *
 * JS: getStatus() → { available, granted: ["steps" | "sleep" | "exercise" | "nutrition_write" | "exercise_write"] }
 *     connect() → { granted } (Health Connect's permission screen: the read + write permissions)
 *     writeRecords({ nutrition: [{ cid, version, start, end, kcal, protein, name }],
 *                    exercise: [{ cid, version, start, end, title }],
 *                    deleteNutrition: [cid], deleteExercise: [cid] }) → { granted, written: [cid], deleted: [cid] }
 *     readData({ startTime, endTime }) → { steps: [{ date, count }], sleep: [{ id, startTime, endTime }],
 *                                          exercise: [{ id, type, startTime, endTime, distanceMeters }], granted }
 */
@CapacitorPlugin(name = "HealthConnect")
class HealthConnectPlugin : Plugin() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val stepsPerm = HealthPermission.getReadPermission(StepsRecord::class)
    private val sleepPerm = HealthPermission.getReadPermission(SleepSessionRecord::class)
    private val exercisePerm = HealthPermission.getReadPermission(ExerciseSessionRecord::class)
    private val distancePerm = HealthPermission.getReadPermission(DistanceRecord::class)
    private val nutritionWritePerm = HealthPermission.getWritePermission(NutritionRecord::class)
    private val exerciseWritePerm = HealthPermission.getWritePermission(ExerciseSessionRecord::class)
    private val permissions = setOf(stepsPerm, sleepPerm, exercisePerm, distancePerm, nutritionWritePerm, exerciseWritePerm)

    private fun available(): Boolean =
        HealthConnectClient.getSdkStatus(context) == HealthConnectClient.SDK_AVAILABLE

    private fun client(): HealthConnectClient = HealthConnectClient.getOrCreate(context)

    private fun typesOf(granted: Set<String>): JSArray {
        val out = JSArray()
        if (stepsPerm in granted) out.put("steps")
        if (sleepPerm in granted) out.put("sleep")
        if (exercisePerm in granted) out.put("exercise")
        if (nutritionWritePerm in granted) out.put("nutrition_write")
        if (exerciseWritePerm in granted) out.put("exercise_write")
        return out
    }

    private fun resolveGranted(call: PluginCall) {
        if (!available()) {
            call.resolve(JSObject().put("available", false).put("granted", JSArray()))
            return
        }
        scope.launch {
            try {
                val granted = client().permissionController.getGrantedPermissions()
                call.resolve(JSObject().put("available", true).put("granted", typesOf(granted)))
            } catch (e: Exception) {
                call.resolve(JSObject().put("available", true).put("granted", JSArray()))
            }
        }
    }

    @PluginMethod
    fun getStatus(call: PluginCall) = resolveGranted(call)

    @PluginMethod
    fun connect(call: PluginCall) {
        if (!available()) {
            call.resolve(JSObject().put("available", false).put("granted", JSArray()))
            return
        }
        val intent = PermissionController.createRequestPermissionResultContract().createIntent(context, permissions)
        startActivityForResult(call, intent, "permissionsResult")
    }

    @ActivityCallback
    fun permissionsResult(call: PluginCall?, result: ActivityResult) {
        if (call != null) resolveGranted(call)
    }

    @PluginMethod
    fun readData(call: PluginCall) {
        if (!available()) {
            call.reject("Health Connect is not available")
            return
        }
        val start = Instant.ofEpochMilli(call.getLong("startTime") ?: (System.currentTimeMillis() - 14L * 86_400_000L))
        val end = Instant.ofEpochMilli(call.getLong("endTime") ?: System.currentTimeMillis())
        scope.launch(Dispatchers.IO) {
            val out = JSObject()
            try {
                val hc = client()
                val granted = hc.permissionController.getGrantedPermissions()
                out.put("granted", typesOf(granted))
                out.put("steps", if (stepsPerm in granted) readSteps(hc, start, end) else JSArray())
                out.put("sleep", if (sleepPerm in granted) readSleep(hc, start, end) else JSArray())
                out.put("exercise", if (exercisePerm in granted) readExercise(hc, start, end, distancePerm in granted) else JSArray())
                call.resolve(out)
            } catch (e: Exception) {
                call.reject("Health Connect read failed", e)
            }
        }
    }

    /**
     * Upsert / delete the app's own nutrition and strength-workout records. Each kind is skipped when its write
     * permission is missing; a failed record is left out of `written` / `deleted` so JS retries it next time.
     */
    @PluginMethod
    fun writeRecords(call: PluginCall) {
        if (!available()) {
            call.reject("Health Connect is not available")
            return
        }
        val nutrition = call.getArray("nutrition") ?: JSArray()
        val exercise = call.getArray("exercise") ?: JSArray()
        val delNutrition = call.getArray("deleteNutrition") ?: JSArray()
        val delExercise = call.getArray("deleteExercise") ?: JSArray()
        scope.launch(Dispatchers.IO) {
            try {
                val hc = client()
                val granted = hc.permissionController.getGrantedPermissions()
                val written = JSArray()
                val deleted = JSArray()
                if (nutritionWritePerm in granted) {
                    for (i in 0 until nutrition.length()) {
                        val o = nutrition.getJSONObject(i)
                        val cid = o.getString("cid")
                        if (!cid.startsWith("70-")) continue
                        try {
                            val start = Instant.ofEpochMilli(o.getLong("start"))
                            val end = Instant.ofEpochMilli(o.getLong("end"))
                            val name = o.optString("name", "")
                            hc.insertRecords(listOf(NutritionRecord(
                                startTime = start, startZoneOffset = offsetAt(start),
                                endTime = end, endZoneOffset = offsetAt(end),
                                metadata = Metadata.manualEntry(clientRecordId = cid, clientRecordVersion = o.getLong("version")),
                                energy = Energy.kilocalories(o.optDouble("kcal", 0.0).coerceIn(0.0, 100_000.0)),
                                protein = Mass.grams(o.optDouble("protein", 0.0).coerceIn(0.0, 100_000.0)),
                                name = name.ifBlank { null }?.take(200),
                            )))
                            written.put(cid)
                        } catch (_: Exception) { /* retried next time */ }
                    }
                    deleteByCid(hc, NutritionRecord::class, delNutrition, deleted)
                }
                if (exerciseWritePerm in granted) {
                    for (i in 0 until exercise.length()) {
                        val o = exercise.getJSONObject(i)
                        val cid = o.getString("cid")
                        if (!cid.startsWith("70-")) continue
                        try {
                            val start = Instant.ofEpochMilli(o.getLong("start"))
                            val end = Instant.ofEpochMilli(o.getLong("end"))
                            hc.insertRecords(listOf(ExerciseSessionRecord(
                                startTime = start, startZoneOffset = offsetAt(start),
                                endTime = end, endZoneOffset = offsetAt(end),
                                metadata = Metadata.manualEntry(clientRecordId = cid, clientRecordVersion = o.getLong("version")),
                                // Only strength training is ever written: never cycling, steps or sleep.
                                exerciseType = ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING,
                                title = o.optString("title", "").ifBlank { null },
                            )))
                            written.put(cid)
                        } catch (_: Exception) { /* retried next time */ }
                    }
                    deleteByCid(hc, ExerciseSessionRecord::class, delExercise, deleted)
                }
                call.resolve(JSObject().put("granted", typesOf(granted)).put("written", written).put("deleted", deleted))
            } catch (e: Exception) {
                call.reject("Health Connect write failed", e)
            }
        }
    }

    private fun offsetAt(t: Instant) = ZoneId.systemDefault().rules.getOffset(t)

    private suspend fun <T : Record> deleteByCid(hc: HealthConnectClient, type: KClass<T>, cids: JSArray, deleted: JSArray) {
        for (i in 0 until cids.length()) {
            val cid = cids.getString(i)
            if (!cid.startsWith("70-")) continue // only the app's own records
            try {
                hc.deleteRecords(type, recordIdsList = emptyList(), clientRecordIdsList = listOf(cid))
                deleted.put(cid)
            } catch (_: Exception) { /* retried next time */ }
        }
    }

    /** Daily step totals (local days), deduplicated by Health Connect's aggregation. */
    private suspend fun readSteps(hc: HealthConnectClient, start: Instant, end: Instant): JSArray {
        val zone = ZoneId.systemDefault()
        val rows = hc.aggregateGroupByPeriod(
            AggregateGroupByPeriodRequest(
                metrics = setOf(StepsRecord.COUNT_TOTAL),
                timeRangeFilter = TimeRangeFilter.between(LocalDateTime.ofInstant(start, zone), LocalDateTime.ofInstant(end, zone)),
                timeRangeSlicer = Period.ofDays(1),
            ),
        )
        val out = JSArray()
        for (row in rows) {
            val count = row.result[StepsRecord.COUNT_TOTAL] ?: continue
            out.put(JSObject().put("date", row.startTime.toLocalDate().toString()).put("count", count))
        }
        return out
    }

    private suspend fun <T : Record> readAll(hc: HealthConnectClient, type: KClass<T>, start: Instant, end: Instant): List<T> {
        val all = mutableListOf<T>()
        var token: String? = null
        do {
            val page = hc.readRecords(ReadRecordsRequest(type, TimeRangeFilter.between(start, end), pageToken = token))
            all.addAll(page.records)
            token = page.pageToken
        } while (!token.isNullOrEmpty())
        return all
    }

    private suspend fun readSleep(hc: HealthConnectClient, start: Instant, end: Instant): JSArray {
        val out = JSArray()
        for (s in readAll(hc, SleepSessionRecord::class, start, end)) {
            out.put(JSObject().put("id", s.metadata.id).put("startTime", s.startTime.toEpochMilli()).put("endTime", s.endTime.toEpochMilli()))
        }
        return out
    }

    private suspend fun readExercise(hc: HealthConnectClient, start: Instant, end: Instant, withDistance: Boolean): JSArray {
        val out = JSArray()
        for (e in readAll(hc, ExerciseSessionRecord::class, start, end)) {
            val type = when (e.exerciseType) {
                ExerciseSessionRecord.EXERCISE_TYPE_BIKING -> "biking"
                ExerciseSessionRecord.EXERCISE_TYPE_BIKING_STATIONARY -> "biking_stationary"
                else -> continue // only cycling becomes a ride
            }
            var meters = 0.0
            if (withDistance) {
                try {
                    val agg = hc.aggregate(AggregateRequest(setOf(DistanceRecord.DISTANCE_TOTAL), TimeRangeFilter.between(e.startTime, e.endTime)))
                    meters = agg[DistanceRecord.DISTANCE_TOTAL]?.inMeters ?: 0.0
                } catch (_: Exception) { /* no distance */ }
            }
            out.put(
                JSObject().put("id", e.metadata.id).put("type", type)
                    .put("startTime", e.startTime.toEpochMilli()).put("endTime", e.endTime.toEpochMilli())
                    .put("distanceMeters", meters),
            )
        }
        return out
    }
}
